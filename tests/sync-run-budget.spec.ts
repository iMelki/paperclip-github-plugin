import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  CHECKPOINT_KEY_PREFIX, REGISTRY_SCOPE, SCOPE_ERROR, createHarness, githubFixture, importedPaperclipTitles,
  installClock, issueTitle, loseScopeForState, readCheckpoints, readSyncState, runScheduledJob,
  assertCallStartedInsideDeadline, type CompanyFixture, type FixtureHooks, type RepoFixture, type SyncStateView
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
