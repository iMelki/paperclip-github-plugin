import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  SyncBudgetExhaustedError, SyncInvocationScopeLostError, isInvocationScopeError, isRunStoppingBudgetOrScopeError,
  toInvocationScopeLostError
} from '../src/sync-run-budget.ts';
import {
  CHECKPOINT_KEY_PREFIX, REGISTRY_SCOPE, SCOPE_ERROR, createHarness, githubFixture, importedPaperclipTitles,
  installClock, issueTitle, loseScopeForState, readCheckpoints, readSyncState, runScheduledJob,
  assertCallStartedInsideDeadline, type CheckpointView, type CompanyFixture, type FixtureHooks, type RepoFixture, type SyncStateView
} from './sync-budget-fixture.ts';

// Behavior contract for the per-job time budget, the resume checkpoint, and the scope-expiry stop.
// One Paperclip issue creation costs 70 seconds of fake time, so a 4 minute budget fits 4 of them.

const COMPANY = 'company-budget';
const SOLO: CompanyFixture[] = [{ companyId: COMPANY, projectId: 'project-budget', repo: { slug: 'big', issueCount: 10 } }];
const DAY = 24 * 60 * 60_000;

async function withFixture<T>(
  repos: RepoFixture[], hooks: FixtureHooks | undefined,
  body: (clock: ReturnType<typeof installClock>) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(repos, hooks);
  const clock = installClock();
  try {
    return await body(clock);
  } finally {
    clock.restore();
    globalThis.fetch = originalFetch;
  }
}

async function saveMappings(harness: Awaited<ReturnType<typeof createHarness>>, repos: RepoFixture[]) {
  await harness.performAction('settings.saveRegistration', {
    companyId: COMPANY,
    mappings: repos.map((repo) => ({
      id: repo.slug, companyId: COMPANY, paperclipProjectId: `project-${repo.slug}`,
      paperclipProjectName: repo.slug, repositoryUrl: `fixture/${repo.slug}`,
    })),
    advancedSettings: { defaultStatus: 'backlog', ignoredIssueAuthorUsernames: [] },
  });
}

function chargeCreates(harness: Awaited<ReturnType<typeof createHarness>>, clock: ReturnType<typeof installClock>, ms = 70_000) {
  const created: string[] = [];
  const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
  harness.ctx.issues.create = async (input) => {
    clock.now += ms;
    created.push(String((input as { title?: unknown }).title));
    return originalCreate(input);
  };
  return created;
}

test('a run that exceeds its time budget stops before it, then resumes from the checkpoint and imports every issue once', async () => {
  await withFixture([SOLO[0].repo], undefined, async (clock) => {
    const harness = await createHarness(SOLO);
    const created = chargeCreates(harness, clock);
    let runStart = clock.now;
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      assertCallStartedInsideDeadline('a Paperclip call', runStart, clock.now);
      return originalCreate(input);
    };

    const states: SyncStateView[] = [];
    for (let run = 0; run < 6; run += 1) {
      runStart = clock.now;
      states.push(await runScheduledJob(harness));
      clock.now += 60_000;
      if (states[states.length - 1].status === 'success') break;
    }
    assert.deepEqual(states.map((state) => state.status), ['partial', 'partial', 'success'], JSON.stringify(states));
    assert.deepEqual(states.map((state) => state.createdIssuesCount), [4, 4, 2]);
    assert.match(states[0].message ?? '', /time budget/i);
    assert.equal(created.length, 10);
    assert.equal(new Set(created).size, 10, 'no GitHub issue was created twice');
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 10);
    assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY], undefined, 'the finished cycle cleared the checkpoint');
  });
});

test('a partial run saves the repository and the last fully processed issue under its own company key', async () => {
  await withFixture([SOLO[0].repo], undefined, async (clock) => {
    const harness = await createHarness(SOLO);
    chargeCreates(harness, clock);
    assert.equal((await runScheduledJob(harness)).status, 'partial');
    const saved = readCheckpoints(harness, [COMPANY])[COMPANY];
    assert.equal(saved?.repositoryUrl, 'https://github.com/fixture/big');
    assert.equal(saved?.phase, 'import');
    assert.equal(saved?.lastIssueNumber, 4);
  });
});

test('a run that finishes inside its budget leaves no checkpoint behind', async () => {
  await withFixture([SOLO[0].repo], undefined, async () => {
    const harness = await createHarness(SOLO);
    const state = await runScheduledJob(harness);
    assert.equal(state.status, 'success', JSON.stringify(state));
    assert.equal(state.createdIssuesCount, 10);
    assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY], undefined);
  });
});

test('the first invocation-scope error stops the run at once, and with a dead state store nothing is saved but nothing is lost', async () => {
  await withFixture([SOLO[0].repo], undefined, async () => {
    const harness = await createHarness(SOLO);
    assert.equal((await runScheduledJob(harness)).status, 'success');

    // The host drops the run's scope at its first Paperclip read; from then on state calls fail too.
    let scopeErrors = 0;
    let restoreState: () => void = () => undefined;
    const originalGet = harness.ctx.issues.get.bind(harness.ctx.issues);
    harness.ctx.issues.get = async () => {
      scopeErrors += 1;
      restoreState = loseScopeForState(harness);
      throw new Error(SCOPE_ERROR);
    };
    const secondRun = harness.runJob('sync.github-issues', { trigger: 'schedule', scheduledAt: new Date(Date.now() + DAY).toISOString() });
    await secondRun.catch(() => undefined);
    assert.equal(scopeErrors, 1, 'the run kept calling Paperclip after the first scope error');
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 10);

    // A healthy host later: the orphaned running state is finalized, then a run completes with no duplicates.
    restoreState();
    harness.ctx.issues.get = originalGet;
    await runScheduledJob(harness, new Date(Date.now() + 2 * DAY).toISOString());
    const recovered = await runScheduledJob(harness, new Date(Date.now() + 3 * DAY).toISOString());
    assert.equal(recovered.status, 'success', JSON.stringify(recovered));
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 10);
  });
});

test('a scope loss in the middle of an import leaves a checkpoint that is not ahead of the saved registry, and the next run finishes without duplicates', async () => {
  await withFixture([SOLO[0].repo], undefined, async (clock) => {
    const harness = await createHarness(SOLO);
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    let createCalls = 0;
    let scopeLost = true;
    let restoreState: () => void = () => undefined;
    harness.ctx.issues.create = async (input) => {
      createCalls += 1;
      clock.now += 1_000;
      if (scopeLost && createCalls >= 3) {
        restoreState = loseScopeForState(harness);
        throw new Error(SCOPE_ERROR.replace('issues.get', 'issues.create'));
      }
      return originalCreate(input);
    };

    await harness.runJob('sync.github-issues', { trigger: 'schedule' }).catch(() => undefined);
    assert.equal(createCalls, 3, 'the run kept calling Paperclip after the first scope error');
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 2);

    // Read straight from the store: what survived the loss is the mid-run save.
    const checkpoint = readCheckpoints(harness, [COMPANY])[COMPANY];
    assert.equal(checkpoint?.lastIssueNumber, 2, 'the failed issue is not marked processed');
    const registry = (harness.getState(REGISTRY_SCOPE) ?? []) as Array<{ githubIssueNumber: number }>;
    const registeredNumbers = registry.map((entry) => entry.githubIssueNumber).sort((a, b) => a - b);
    assert.deepEqual(registeredNumbers, [1, 2], 'the registry holds every issue the checkpoint calls done');

    scopeLost = false;
    restoreState();
    await runScheduledJob(harness, new Date(Date.now() + DAY).toISOString());
    const recovered = await runScheduledJob(harness, new Date(Date.now() + 2 * DAY).toISOString());
    assert.equal(recovered.status, 'success', JSON.stringify(recovered));
    const titles = await importedPaperclipTitles(harness, COMPANY);
    assert.equal(titles.length, 10);
    assert.equal(new Set(titles).size, 10);
  });
});

test('a resumed run goes through repositories in order, does not list the finished ones again, and imports every issue once', async () => {
  const repos = [{ slug: 'a', issueCount: 3 }, { slug: 'b', issueCount: 3 }, { slug: 'c', issueCount: 3 }];
  const listed: string[][] = [[]];
  await withFixture(repos, { onIssueList: (slug) => listed[listed.length - 1].push(slug) }, async (clock) => {
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo: repos[0] }]);
    await saveMappings(harness, repos);
    const created = chargeCreates(harness, clock);
    const states: SyncStateView[] = [];
    for (let run = 0; run < 5; run += 1) {
      states.push(await runScheduledJob(harness));
      clock.now += 60_000;
      if (states[states.length - 1].status === 'success') break;
      listed.push([]);
    }
    assert.deepEqual(states.map((state) => state.status), ['partial', 'partial', 'success'], JSON.stringify(states));
    assert.deepEqual(created, repos.flatMap((repo) => [1, 2, 3].map((n) => issueTitle(repo.slug, n))));
    // Run 1 lists a, b, c. Run 2 resumes in b: a is finished and is not listed again. Run 3 resumes in c.
    assert.deepEqual(listed.map((run) => [...new Set(run)]), [['a', 'b', 'c'], ['b', 'c'], ['c']]);
  });
});

test('a run whose planning alone would cross the host deadline plans only what fits, and the next run plans the rest', async () => {
  const repos = [{ slug: 'a', issueCount: 1 }, { slug: 'b', issueCount: 1 }, { slug: 'c', issueCount: 1 }];
  let runStart = 0;
  const listedPerRun: string[][] = [];
  await withFixture(repos, undefined, async (clock) => {
    globalThis.fetch = githubFixture(repos, {
      onIssueList: (slug) => {
        assertCallStartedInsideDeadline(`listing ${slug}`, runStart, clock.now);
        listedPerRun[listedPerRun.length - 1].push(slug);
        clock.now += 150_000;
      },
    });
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo: repos[0] }]);
    await saveMappings(harness, repos);
    const created = chargeCreates(harness, clock, 1_000);
    let last: SyncStateView = { status: '' };
    for (let run = 0; run < 12 && last.status !== 'success'; run += 1) {
      runStart = clock.now;
      listedPerRun.push([]);
      last = await runScheduledJob(harness);
      clock.now += 60_000;
    }
    assert.equal(last.status, 'success', JSON.stringify(listedPerRun));
    assert.deepEqual(listedPerRun[0], ['a', 'b'], 'the first run left repository c for a later run');
    assert.deepEqual(created, ['a issue 1', 'b issue 1', 'c issue 1']);
  });
});

test('a run that spends its whole budget before its first item still finishes one item, so a resumed cycle always moves', async () => {
  const repo = { slug: 'slow', issueCount: 3 };
  await withFixture([repo], undefined, async (clock) => {
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo }]);
    const originalList = harness.ctx.issues.list.bind(harness.ctx.issues);
    harness.ctx.issues.list = async (input) => {
      clock.now += 5 * 60_000;
      return originalList(input);
    };
    const position = () => {
      const { savedAt: _savedAt, ...rest } = (readCheckpoints(harness, [COMPANY])[COMPANY] ?? {}) as Record<string, unknown>;
      return JSON.stringify(rest);
    };
    let last: SyncStateView = { status: '' };
    const seen = new Set<string>([position()]);
    for (let run = 0; run < 12 && last.status !== 'success'; run += 1) {
      last = await runScheduledJob(harness);
      clock.now += 60_000;
      if (last.status === 'partial') {
        assert.ok(!seen.has(position()), `run ${run + 1} stopped where the run before it stopped: ${position()}`);
        seen.add(position());
      }
    }
    assert.equal(last.status, 'success', JSON.stringify(last));
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 3);
  });
});

test('a budget stop in the sync phase resumes in the sync phase and checks every issue once per cycle', async () => {
  const repo = { slug: 'big', issueCount: 10 };
  let checks = 0;
  await withFixture([repo], undefined, async (clock) => {
    globalThis.fetch = githubFixture([repo], { onStatusSnapshot: () => { checks += 1; clock.now += 70_000; } });
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo }]);
    assert.equal((await runScheduledJob(harness)).status, 'partial', 'the first cycle needs the sync phase and stops in it');
    const phases: string[] = [];
    const states: SyncStateView[] = [];
    for (let run = 0; run < 6; run += 1) {
      phases.push(readCheckpoints(harness, [COMPANY])[COMPANY]?.phase ?? 'none');
      clock.now += 60_000;
      states.push(await runScheduledJob(harness));
      if (states[run].status === 'success') break;
    }
    assert.equal(states[states.length - 1].status, 'success', JSON.stringify(states));
    assert.ok(phases.includes('sync'), `a run stopped inside the sync phase: ${phases}`);
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 10);
    assert.equal(checks, 10, 'every imported issue was status-checked exactly once in the cycle');
  });
});

async function seedPullRequestLinks(
  harness: Awaited<ReturnType<typeof createHarness>>, clock: ReturnType<typeof installClock>, slug: string, count: number
) {
  for (let number = 1; number <= count; number += 1) {
    const issue = await harness.ctx.issues.create({ companyId: COMPANY, projectId: 'project-budget', title: `Native ${slug} ${number}` });
    await harness.ctx.entities.upsert({
      entityType: 'paperclip-github-plugin.pull-request-link', scopeKind: 'issue', scopeId: issue.id,
      externalId: `https://github.com/fixture/${slug}/pull/${number}`, title: `Pull request ${number}`, status: 'open',
      data: {
        companyId: COMPANY, paperclipProjectId: 'project-budget', repositoryUrl: `https://github.com/fixture/${slug}`,
        githubPullRequestNumber: number, githubPullRequestUrl: `https://github.com/fixture/${slug}/pull/${number}`,
        githubPullRequestState: 'open', title: `Pull request ${number}`, syncedAt: new Date(clock.now).toISOString(),
      },
    });
  }
}

// `linkRepo` is the mapped repository for in-repository links, or an unmapped one for the external phase.
for (const { phase, linkRepo } of [{ phase: 'pr-links', linkRepo: 'prs' }, { phase: 'external-pull-requests', linkRepo: 'elsewhere' }]) {
  test(`a budget stop in the ${phase} phase resumes after the last finished group and syncs every link once`, async () => {
    const mapped = { slug: 'prs', issueCount: 0 };
    const pulls: number[] = [];
    await withFixture([mapped], undefined, async (clock) => {
      globalThis.fetch = githubFixture([mapped], { onPullFetch: (_slug, number) => { pulls.push(number); clock.now += 70_000; } });
      const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo: mapped }]);
      await seedPullRequestLinks(harness, clock, linkRepo, 6);
      const first = await runScheduledJob(harness);
      assert.equal(first.status, 'partial', JSON.stringify(first));
      assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY]?.phase, phase);
      assert.equal(pulls.length, 4, 'the run stopped between pull request groups at its budget');
      clock.now += 60_000;
      const second = await runScheduledJob(harness);
      assert.equal(second.status, 'success', JSON.stringify(second));
      assert.deepEqual([...pulls].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6], 'each link was synced exactly once');
    });
  });
}

test('the budget clock starts before the run setup, so slow setup shortens the run', async () => {
  await withFixture([SOLO[0].repo], undefined, async (clock) => {
    const harness = await createHarness(SOLO);
    const created = chargeCreates(harness, clock);
    const originalResolve = harness.ctx.secrets.resolve.bind(harness.ctx.secrets);
    harness.ctx.secrets.resolve = async (...args: Parameters<typeof originalResolve>) => {
      clock.now += 100_000;
      return originalResolve(...args);
    };
    const state = await runScheduledJob(harness);
    assert.equal(state.status, 'partial', JSON.stringify(state));
    assert.ok(created.length <= 2, `${created.length} issues were created after 100 seconds of setup in a 240 second budget`);
  });
});

test('a scope error in the import phase, with state still writable, does not mark the failed issue done', async () => {
  await withFixture([SOLO[0].repo], undefined, async () => {
    const harness = await createHarness(SOLO);
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    let createCalls = 0;
    harness.ctx.issues.create = async (input) => {
      createCalls += 1;
      if (createCalls === 3) throw new Error(SCOPE_ERROR.replace('issues.get', 'issues.create'));
      return originalCreate(input);
    };
    const failed = await runScheduledJob(harness);
    assert.equal(failed.status, 'error', JSON.stringify(failed));
    assert.match(failed.message ?? '', /invocation scope/i);
    assert.equal(createCalls, 3, 'the run kept calling Paperclip after the first scope error');
    assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY]?.lastIssueNumber, 2);
    const recovered = await runScheduledJob(harness, new Date(Date.now() + DAY).toISOString());
    assert.equal(recovered.status, 'success', JSON.stringify(recovered));
    assert.equal(new Set(await importedPaperclipTitles(harness, COMPANY)).size, 10);
  });
});

test('a scope error in the sync phase, with state still writable, does not mark the failed issue done', async () => {
  await withFixture([SOLO[0].repo], undefined, async () => {
    const harness = await createHarness(SOLO);
    assert.equal((await runScheduledJob(harness)).status, 'success');
    const originalGet = harness.ctx.issues.get.bind(harness.ctx.issues);
    let reads = 0;
    harness.ctx.issues.get = async (...args) => {
      const phase = (readSyncState(harness) as { progress?: { phase?: string } }).progress?.phase;
      if (phase !== 'syncing') return originalGet(...args);
      reads += 1;
      throw new Error(SCOPE_ERROR);
    };
    const failed = await runScheduledJob(harness, new Date(Date.now() + DAY).toISOString());
    assert.equal(failed.status, 'error', JSON.stringify(failed));
    assert.equal(reads, 1);
    const saved = readCheckpoints(harness, [COMPANY])[COMPANY];
    assert.equal(saved?.phase, 'sync');
    assert.equal(saved?.lastIssueNumber, undefined, 'the issue whose read failed is not marked synced');
    harness.ctx.issues.get = originalGet;
  });
});

test('a budget stop right after the last import item resumes before the transfer reconciliation', async () => {
  const repo = { slug: 'four', issueCount: 4 };
  await withFixture([repo], undefined, async (clock) => {
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo }]);
    chargeCreates(harness, clock);
    assert.equal((await runScheduledJob(harness)).status, 'partial');
    const saved = readCheckpoints(harness, [COMPANY])[COMPANY];
    assert.equal(saved?.phase, 'import', 'the run did not go on into the sync phase after its budget was spent');
    assert.equal(saved?.lastIssueNumber, 4);
    clock.now += 60_000;
    assert.equal((await runScheduledJob(harness)).status, 'success');
  });
});

// A run resumed inside an external phase must keep the saved item key. The saved position may stay or move
// forward, never backward, so every checkpoint write of the resumed run carries a key.
async function seedIssueLinks(
  harness: Awaited<ReturnType<typeof createHarness>>, clock: ReturnType<typeof installClock>, slug: string, count: number
) {
  for (let number = 1; number <= count; number += 1) {
    const issue = await harness.ctx.issues.create({ companyId: COMPANY, projectId: 'project-budget', title: `Native ${slug} ${number}` });
    await harness.ctx.entities.upsert({
      entityType: 'paperclip-github-plugin.issue-link', scopeKind: 'issue', scopeId: issue.id,
      externalId: `https://github.com/fixture/${slug}/issues/${number}`, title: `Issue ${number}`, status: 'open',
      data: {
        companyId: COMPANY, paperclipProjectId: 'project-budget', repositoryUrl: `https://github.com/fixture/${slug}`,
        githubIssueId: 90_000 + number, githubIssueNumber: number,
        githubIssueUrl: `https://github.com/fixture/${slug}/issues/${number}`,
        githubIssueState: 'open', commentsCount: 0, syncedAt: new Date(clock.now).toISOString(),
      },
    });
  }
}

// Items 1 to 3 finished in the first run, so they are fetched once. The item the budget or the scope loss cut
// short is fetched again (the work is idempotent), and every item is fetched at least once.
function assertFinishedItemsSyncedOnce(fetched: number[]) {
  for (const number of [1, 2, 3]) assert.equal(fetched.filter((n) => n === number).length, 1, `item ${number} was synced again`);
  assert.deepEqual([...new Set(fetched)].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
}

const EXTERNAL_PHASES = [
  { phase: 'external-pull-requests', seed: seedPullRequestLinks, hook: 'onPullFetch' as const },
  { phase: 'external-issues', seed: seedIssueLinks, hook: 'onIssueGet' as const },
];

for (const { phase, seed, hook } of EXTERNAL_PHASES) {
  const resumedRunSetup = async (clock: ReturnType<typeof installClock>) => {
    const mapped = { slug: 'prs', issueCount: 0 };
    const fetched: number[] = [];
    globalThis.fetch = githubFixture([mapped], { [hook]: (_slug: string, number: number) => { fetched.push(number); clock.now += 70_000; } });
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo: mapped }]);
    await seed(harness, clock, 'elsewhere', 6);
    const first = await runScheduledJob(harness);
    assert.equal(first.status, 'partial', JSON.stringify(first));
    const savedKey = readCheckpoints(harness, [COMPANY])[COMPANY]?.lastItemKey;
    assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY]?.phase, phase);
    assert.ok(savedKey, 'the first run saved the key of the last finished item');
    assert.equal(fetched.length, 4);
    const writes: Array<{ phase?: string; lastItemKey?: string }> = [];
    const originalSet = harness.ctx.state.set.bind(harness.ctx.state);
    harness.ctx.state.set = async (scope, value) => {
      if (scope.stateKey.startsWith(CHECKPOINT_KEY_PREFIX)) writes.push(value as { phase?: string; lastItemKey?: string });
      return originalSet(scope, value);
    };
    clock.now += 60_000;
    return { harness, fetched, savedKey, writes };
  };

  test(`a run resumed in ${phase} whose budget is spent at phase start still finishes an item and never saves an earlier key`, async () => {
    await withFixture([{ slug: 'prs', issueCount: 0 }], undefined, async (clock) => {
      const { harness, fetched, savedKey, writes } = await resumedRunSetup(clock);
      const originalResolve = harness.ctx.secrets.resolve.bind(harness.ctx.secrets);
      harness.ctx.secrets.resolve = async (...args: Parameters<typeof originalResolve>) => {
        clock.now += 245_000;
        return originalResolve(...args);
      };
      const second = await runScheduledJob(harness);
      assert.equal(second.status, 'partial', JSON.stringify(second));
      assert.ok(fetched.length > 4, 'the resumed run finished at least one item');
      assert.ok(writes.length > 0 && writes.every((write) => write.lastItemKey), `a save lost the key: ${JSON.stringify(writes)}`);
      const moved = readCheckpoints(harness, [COMPANY])[COMPANY];
      assert.equal(moved?.phase, phase);
      assert.ok(moved?.lastItemKey && moved.lastItemKey !== savedKey, 'the saved key moved forward');
      harness.ctx.secrets.resolve = originalResolve;
      clock.now += 60_000;
      assert.equal((await runScheduledJob(harness)).status, 'success');
      assertFinishedItemsSyncedOnce(fetched);
    });
  });

  test(`a scope loss on the first item of a run resumed in ${phase} keeps the earlier saved key`, async () => {
    await withFixture([{ slug: 'prs', issueCount: 0 }], undefined, async (clock) => {
      const { harness, fetched, savedKey, writes } = await resumedRunSetup(clock);
      const originalGet = harness.ctx.issues.get.bind(harness.ctx.issues);
      let scopeErrors = 0;
      harness.ctx.issues.get = async () => {
        scopeErrors += 1;
        throw new Error(SCOPE_ERROR);
      };
      const second = await runScheduledJob(harness, new Date(clock.now + DAY).toISOString());
      assert.equal(second.status, 'error', JSON.stringify(second));
      assert.equal(scopeErrors, 1, 'the run stopped at the first scope error');
      assert.ok(writes.every((write) => write.lastItemKey), `a save lost the key: ${JSON.stringify(writes)}`);
      const kept = readCheckpoints(harness, [COMPANY])[COMPANY];
      assert.equal(kept?.phase, phase);
      assert.equal(kept?.lastItemKey, savedKey, 'the failed first item does not move or drop the saved key');
      harness.ctx.issues.get = originalGet;
      const third = await runScheduledJob(harness, new Date(clock.now + 2 * DAY).toISOString());
      assert.equal(third.status, 'success', JSON.stringify(third));
      assertFinishedItemsSyncedOnce(fetched);
    });
  });
}

test('a repository mapped to two projects resumes only its first mapping; the second starts from its first issue', async () => {
  const repo = { slug: 'dup', issueCount: 6 };
  await withFixture([repo], undefined, async (clock) => {
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-dup-1', repo }]);
    await harness.performAction('settings.saveRegistration', {
      companyId: COMPANY,
      mappings: ['dup-1', 'dup-2'].map((id) => ({
        id, companyId: COMPANY, paperclipProjectId: `project-${id}`, paperclipProjectName: id, repositoryUrl: 'fixture/dup',
      })),
      advancedSettings: { defaultStatus: 'backlog', ignoredIssueAuthorUsernames: [] },
    });
    chargeCreates(harness, clock);
    const issuesByProject = new Map<string, number[]>();
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      const { projectId, title } = input as { projectId?: string; title?: string };
      issuesByProject.set(String(projectId), [...(issuesByProject.get(String(projectId)) ?? []), Number(String(title).split(' ').pop())]);
      return originalCreate(input);
    };
    let last: SyncStateView = { status: '' };
    for (let run = 0; run < 8 && last.status !== 'success'; run += 1) {
      last = await runScheduledJob(harness);
      clock.now += 60_000;
    }
    assert.equal(last.status, 'success', JSON.stringify(last));
    for (const projectId of ['project-dup-1', 'project-dup-2']) {
      assert.deepEqual(
        [...(issuesByProject.get(projectId) ?? [])].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6],
        `${projectId} imported every issue once`
      );
    }
  });
});

test('a pause inside the second mapping of a repository resumes that mapping after its last issue, without revisiting the first or restarting the second', async () => {
  const repo = { slug: 'dup', issueCount: 6 };
  await withFixture([repo], undefined, async (clock) => {
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-dup-1', repo }]);
    await harness.performAction('settings.saveRegistration', {
      companyId: COMPANY,
      mappings: ['dup-1', 'dup-2'].map((id) => ({
        id, companyId: COMPANY, paperclipProjectId: `project-${id}`, paperclipProjectName: id, repositoryUrl: 'fixture/dup',
      })),
      advancedSettings: { defaultStatus: 'backlog', ignoredIssueAuthorUsernames: [] },
    });
    chargeCreates(harness, clock);
    let run = 0;
    const createsByRun: Array<Array<{ projectId: string; number: number }>> = [];
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      const { projectId, title } = input as { projectId?: string; title?: string };
      (createsByRun[run] ??= []).push({ projectId: String(projectId), number: Number(String(title).split(' ').pop()) });
      return originalCreate(input);
    };
    const writesByRun: CheckpointView[][] = [];
    const originalSet = harness.ctx.state.set.bind(harness.ctx.state);
    harness.ctx.state.set = (async (scope, value) => {
      if (String((scope as { stateKey?: unknown }).stateKey ?? '').startsWith(CHECKPOINT_KEY_PREFIX)) {
        (writesByRun[run] ??= []).push(JSON.parse(JSON.stringify(value)) as CheckpointView);
      }
      return originalSet(scope, value);
    }) as typeof harness.ctx.state.set;

    const states: SyncStateView[] = [];
    const savedAfterRun: Array<CheckpointView | undefined> = [];
    for (; run < 8 && states[states.length - 1]?.status !== 'success'; run += 1) {
      states.push(await runScheduledJob(harness));
      savedAfterRun.push(readCheckpoints(harness, [COMPANY])[COMPANY]);
      clock.now += 60_000;
    }
    assert.equal(states[states.length - 1].status, 'success', JSON.stringify(states));

    // Some run paused while importing the second mapping, part way through it.
    const pausedRun = savedAfterRun.findIndex((saved, i) => saved?.phase === 'import' && states[i]?.status === 'partial' && (createsByRun[i] ?? []).at(-1)?.projectId === 'project-dup-2' && (saved.lastIssueNumber ?? 0) >= 1 && (saved.lastIssueNumber ?? 0) < repo.issueCount); // PROBE: located without mappingId
    assert.ok(pausedRun >= 0, `no run paused inside the second mapping: ${JSON.stringify(savedAfterRun)}`);
    const paused = savedAfterRun[pausedRun]!;
    const pausedAt = paused.lastIssueNumber ?? 0;
    assert.ok(pausedAt >= 1 && pausedAt < repo.issueCount, `paused part way: ${JSON.stringify(paused)}`);
    assert.equal(states[pausedRun].status, 'partial');

    // The next run continues in the second mapping after that issue: it never goes back to the first
    // mapping and never restarts the second one at its first issue.
    const resumeRun = pausedRun + 1;
    const resumeWrites = writesByRun[resumeRun] ?? [];
    assert.ok(resumeWrites.length > 0, 'the resumed run saved its progress');
    assert.ok(
      resumeWrites.every((write) => write.mappingId !== 'dup-1'),
      `the resumed run revisited the first mapping: ${JSON.stringify(resumeWrites)}`
    );
    assert.ok(
      resumeWrites.every((write) => write.phase !== 'import' || (write.lastIssueNumber ?? 0) > pausedAt),
      `the resumed run restarted or rewound the import: ${JSON.stringify(resumeWrites)}`
    );
    const resumeCreates = createsByRun[resumeRun] ?? [];
    assert.ok(resumeCreates.length > 0, 'the resumed run imported the rest of the second mapping');
    assert.ok(
      resumeCreates.every((create) => create.projectId === 'project-dup-2' && create.number > pausedAt),
      `the resumed run created ${JSON.stringify(resumeCreates)}`
    );

    // Across the whole cycle each mapping imported every issue exactly once: nothing skipped, nothing twice.
    const all = createsByRun.flat();
    for (const projectId of ['project-dup-1', 'project-dup-2']) {
      assert.deepEqual(
        all.filter((create) => create.projectId === projectId).map((create) => create.number).sort((a, b) => a - b),
        [1, 2, 3, 4, 5, 6],
        `${projectId} imported every issue once`
      );
    }
    assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 2 * repo.issueCount);
    assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY], undefined, 'the finished cycle cleared the checkpoint');
  });
});

test('budget spent while planning stops at a mapping with an invalid URL: the checkpoint stays and the run is partial', async () => {
  // Repository a has no issues, so its run has no item that could stop the run before the planning stop.
  const repos = [{ slug: 'a', issueCount: 0 }, { slug: 'c', issueCount: 1 }];
  await withFixture(repos, undefined, async (clock) => {
    globalThis.fetch = githubFixture(repos, { onIssueList: () => { clock.now += 5 * 60_000; } });
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo: repos[0] }]);
    await harness.performAction('settings.saveRegistration', {
      companyId: COMPANY,
      mappings: [
        { id: 'a', companyId: COMPANY, paperclipProjectId: 'project-a', paperclipProjectName: 'a', repositoryUrl: 'fixture/a' },
        { id: 'bad', companyId: COMPANY, paperclipProjectId: 'project-bad', paperclipProjectName: 'bad', repositoryUrl: 'not a repository' },
        { id: 'c', companyId: COMPANY, paperclipProjectId: 'project-c', paperclipProjectName: 'c', repositoryUrl: 'fixture/c' },
      ],
      advancedSettings: { defaultStatus: 'backlog', ignoredIssueAuthorUsernames: [] },
    });
    const first = await runScheduledJob(harness);
    assert.equal(first.status, 'partial', JSON.stringify(first));
    const saved = readCheckpoints(harness, [COMPANY])[COMPANY];
    assert.ok(saved, 'the run that stopped while planning kept its checkpoint');
    assert.equal(saved?.repositoryUrl, 'not a repository');
    assert.equal(saved?.phase, 'import');
    assert.deepEqual(await importedPaperclipTitles(harness, COMPANY), [], 'repository c was not planned in this run');
    clock.now += 60_000;
    await runScheduledJob(harness);
    assert.ok((await importedPaperclipTitles(harness, COMPANY)).includes('c issue 1'), 'the next run planned the repositories after the invalid mapping');
  });
});

// A lost invocation scope must stop the run however the worker wrapped it. A failed issue mutation whose
// ledger write also fails is rethrown as AggregateError([mutation error, ledger error]); the host's scope
// error is then a member of the aggregate, not the error itself or its cause.
const LEDGER_ERROR = 'issue interaction ledger unavailable';
const LABEL_TOKEN_ERROR = 'Agent token did not verify; obtain fresh credentials and retry';

test('the scope-loss classifier finds the host scope error in causes and aggregate members, and nothing else', () => {
  const scope = new Error(SCOPE_ERROR);
  const ledger = new Error(LEDGER_ERROR);
  const matches: Array<[string, unknown]> = [
    ['the error itself', scope],
    ['the stop error', new SyncInvocationScopeLostError(SCOPE_ERROR)],
    ['a plain string', SCOPE_ERROR],
    ['its cause', new Error('wrapped', { cause: scope })],
    ['the first member of a mutation and ledger aggregate', new AggregateError([scope, ledger], 'GitHub Sync mutation failed and its result event could not be persisted.')],
    ['a later aggregate member', new AggregateError([ledger, scope])],
    ['an aggregate inside a cause', new Error('outer', { cause: new AggregateError([ledger, scope]) })],
    ['a cause inside an aggregate member', new AggregateError([ledger, new Error('middle', { cause: scope })])],
  ];
  for (const [label, error] of matches) {
    assert.equal(isInvocationScopeError(error), true, label);
    assert.equal(isRunStoppingBudgetOrScopeError(error), true, label);
  }

  const selfCaused = new Error('loops');
  (selfCaused as { cause?: unknown }).cause = selfCaused;
  const member = new Error('member');
  const cyclicAggregate = new AggregateError([member, ledger], 'cyclic');
  (member as { cause?: unknown }).cause = cyclicAggregate;
  let longChain: Error = new Error('root');
  for (let depth = 0; depth < 5_000; depth += 1) longChain = new Error(`level ${depth}`, { cause: longChain });
  const misses: Array<[string, unknown]> = [
    ['a self-caused error', selfCaused],
    ['an aggregate whose member is caused by the aggregate', cyclicAggregate],
    ['an aggregate of ordinary errors', new AggregateError([ledger, new Error('validation failed')], 'two failures')],
    ['the label token rejection', new Error(LABEL_TOKEN_ERROR)],
    ['the label token rejection inside an aggregate', new AggregateError([new Error(LABEL_TOKEN_ERROR), ledger])],
    ['a very long cause chain without the scope error', longChain],
    ['nothing', undefined],
  ];
  for (const [label, error] of misses) {
    assert.equal(isInvocationScopeError(error), false, label);
    assert.equal(isRunStoppingBudgetOrScopeError(error), false, label);
  }

  const stop = toInvocationScopeLostError(new AggregateError([scope, ledger]));
  assert.ok(stop instanceof SyncInvocationScopeLostError);
  assert.equal(stop.rawMessage, SCOPE_ERROR, 'the stop error keeps the host message, not the aggregate message');
});

test('a budget stop nested in a cause or an aggregate still stops the run', () => {
  const budget = new SyncBudgetExhaustedError(240_000);
  assert.equal(isRunStoppingBudgetOrScopeError(new AggregateError([budget, new Error(LEDGER_ERROR)])), true);
  assert.equal(isRunStoppingBudgetOrScopeError(new Error('wrapped', { cause: budget })), true);
  assert.equal(isInvocationScopeError(new AggregateError([budget])), false, 'a budget stop is not a lost scope');
});

// The first run imports five open issues. Then GitHub issues 2 and 4 close, so the next run moves their
// Paperclip issues to done. Issue 2's status update fails with the host scope error and its ledger write
// fails too, so the worker throws the AggregateError. Issue 4 is the canary: a run that went on would close it.
for (const { ledgerAction, shape } of [
  { ledgerAction: 'status_decision', shape: 'mutation failed and its result event could not be persisted' },
  { ledgerAction: 'update_issue', shape: 'issue mutation failed and its mutation result could not be persisted' },
]) {
  test(`a scope loss wrapped in an AggregateError (${shape}) stops the run at that issue and the next run redoes it once`, async () => {
    const repo = { slug: 'shut', issueCount: 5 };
    const closed = new Set<number>();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = githubFixture([repo], { issueState: (_slug, number) => (closed.has(number) ? 'closed' : 'open') });
    try {
      const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-budget', repo }]);
      assert.equal((await runScheduledJob(harness)).status, 'success');
      const registry = (harness.getState(REGISTRY_SCOPE) ?? []) as Array<{ githubIssueNumber: number; paperclipIssueId: string }>;
      const paperclipIdOf = (number: number) => registry.find((entry) => entry.githubIssueNumber === number)?.paperclipIssueId ?? '';
      const statusOf = async (number: number) => (await harness.ctx.issues.get(paperclipIdOf(number), COMPANY))?.status;

      const updates: string[] = [];
      const comments: string[] = [];
      let thrown: unknown;
      let failUpdate = true;
      let failLedger = true;
      const originalUpdate = harness.ctx.issues.update.bind(harness.ctx.issues);
      const originalComment = harness.ctx.issues.createComment.bind(harness.ctx.issues);
      const originalUpsert = harness.ctx.entities.upsert.bind(harness.ctx.entities);
      harness.ctx.issues.update = async (...args: Parameters<typeof originalUpdate>) => {
        updates.push(args[0]);
        if (failUpdate) {
          failUpdate = false;
          throw new Error(SCOPE_ERROR.replace('issues.get', 'issues.update'));
        }
        return originalUpdate(...args);
      };
      harness.ctx.issues.createComment = async (...args: Parameters<typeof originalComment>) => {
        comments.push(args[0]);
        return originalComment(...args);
      };
      harness.ctx.entities.upsert = async (input) => {
        const data = input.data as { action?: string; outcome?: string } | undefined;
        if (failLedger && data?.action === ledgerAction && data.outcome === 'failed') {
          failLedger = false;
          const error = new Error(LEDGER_ERROR);
          thrown = error;
          throw error;
        }
        return originalUpsert(input);
      };

      closed.add(2);
      closed.add(4);
      const failed = await runScheduledJob(harness, new Date(Date.now() + DAY).toISOString());
      assert.ok(thrown, 'the ledger write of the failed mutation was attempted and failed');
      assert.equal(failed.status, 'error', JSON.stringify(failed));
      assert.match(failed.message ?? '', /invocation scope/i, 'the run reports the lost scope, not one failed issue');
      assert.deepEqual(updates, [paperclipIdOf(2)], 'the run stopped at the issue whose scope was lost');
      assert.equal(await statusOf(4), 'backlog', 'the run did not go on to the next issue');
      const saved = readCheckpoints(harness, [COMPANY])[COMPANY];
      assert.equal(saved?.phase, 'sync');
      assert.equal(saved?.lastIssueNumber, 1, 'the checkpoint did not move past the interrupted issue');

      const recovered = await runScheduledJob(harness, new Date(Date.now() + 2 * DAY).toISOString());
      assert.equal(await statusOf(4), 'done', 'the next run went on through the rest of the repository');
      assert.equal(comments.filter((id) => id === paperclipIdOf(2)).length, 1, 'the transition comment was not posted twice');
      assert.equal((await importedPaperclipTitles(harness, COMPANY)).length, 5, 'no issue was imported twice');
      if (ledgerAction === 'status_decision') {
        // The failed mutation was recorded, so the next run retries it and finishes the cycle.
        assert.equal(recovered.status, 'success', JSON.stringify(recovered));
        assert.equal(await statusOf(2), 'done');
        assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY], undefined);
      } else {
        // The mutation's outcome was never recorded, so the ledger refuses to repeat it blindly: the next run
        // reaches the issue again and reports it as one failed issue instead of guessing.
        assert.equal(recovered.status, 'error', JSON.stringify(recovered));
        assert.match(JSON.stringify(recovered), /uncertain issue mutation/i);
        assert.equal(updates.filter((id) => id === paperclipIdOf(2)).length, 1, 'the uncertain mutation was not repeated');
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}
