import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  CHECKPOINT_KEY_PREFIX, createHarness, githubFixture, importedPaperclipTitles, installClock, issueTitle,
  readCheckpoints, readSyncState, runScheduledJob, assertCallStartedInsideDeadline,
  type CompanyFixture, type SyncStateView
} from './sync-budget-fixture.ts';
import {
  SYNC_LATER_COMPANY_MIN_RESERVE_MS, SYNC_RUN_TIME_BUDGET_MS, SyncRunBudget, resolveResumePosition,
  runGroupsAfterCheckpoint, syncNeedsAttention
} from '../src/sync-run-budget.ts';

// Failure carrying across the runs of one catch-up cycle, and several companies sharing one host job.

const A = 'company-a';
const B = 'company-b';

function twoCompanies(aIssues: number, bIssues: number): CompanyFixture[] {
  return [
    { companyId: A, projectId: 'project-a', repo: { slug: 'alpha', issueCount: aIssues } },
    { companyId: B, projectId: 'project-b', repo: { slug: 'beta', issueCount: bIssues } },
  ];
}

async function withTwoCompanies(
  companies: CompanyFixture[],
  body: (harness: Awaited<ReturnType<typeof createHarness>>, clock: ReturnType<typeof installClock>, created: string[]) => Promise<void>
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(companies.map((company) => company.repo));
  const clock = installClock();
  try {
    const harness = await createHarness(companies);
    const created: string[] = [];
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      clock.now += 70_000;
      created.push(String((input as { title?: unknown }).title));
      return originalCreate(input);
    };
    await body(harness, clock, created);
  } finally {
    clock.restore();
    globalThis.fetch = originalFetch;
  }
}

test('failed issues of a budget-stopped run keep the state at Needs attention until the cycle ends, then the cycle reports them', async () => {
  const solo: CompanyFixture[] = [{ companyId: A, projectId: 'project-a', repo: { slug: 'alpha', issueCount: 10 } }];
  await withTwoCompanies(solo, async (harness, clock) => {
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    let failedOnce = false;
    harness.ctx.issues.create = async (input) => {
      if (!failedOnce && (input as { title?: string }).title === issueTitle('alpha', 2)) {
        failedOnce = true;
        throw new Error('synthetic create failure');
      }
      return originalCreate(input);
    };
    const states: SyncStateView[] = [];
    for (let run = 0; run < 4; run += 1) {
      // The fourth run is a new cycle, due a day after the finished one.
      states.push(await runScheduledJob(harness, run === 3 ? new Date(clock.now + 24 * 60 * 60_000).toISOString() : undefined));
      clock.now += 60_000;
    }
    assert.deepEqual(states.slice(0, 3).map((state) => state.status), ['partial', 'partial', 'error'], JSON.stringify(states));
    // Run 1 had the failure itself. Run 2 was clean, but the cycle's failure is still carried.
    assert.deepEqual(states.slice(0, 3).map((state) => state.erroredIssuesCount), [1, 1, 1]);
    assert.ok(states.slice(0, 2).every(syncNeedsAttention), 'a partial run with failures shows Needs attention');
    assert.match(states[2].message ?? '', /earlier runs|failed/i);
    // The cycle's end cleared the count: the next cycle starts clean and imports the failed issue.
    assert.equal(states[3].status, 'success', JSON.stringify(states[3]));
    assert.equal((await importedPaperclipTitles(harness, A)).length, 10);
  });
});

test('a partial run without failures is not flagged, a partial run with failures is', () => {
  assert.equal(syncNeedsAttention({ status: 'partial', erroredIssuesCount: 0 }), false);
  assert.equal(syncNeedsAttention({ status: 'partial' }), false);
  assert.equal(syncNeedsAttention({ status: 'partial', erroredIssuesCount: 2 }), true);
  assert.equal(syncNeedsAttention({ status: 'error' }), true);
  assert.equal(syncNeedsAttention({ status: 'success', erroredIssuesCount: 0 }), false);
});

test('two companies in one host job share one budget: a later company with enough left starts and gets only what is left', async () => {
  await withTwoCompanies(twoCompanies(1, 4), async (harness, clock, created) => {
    let jobStart = clock.now;
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      assertCallStartedInsideDeadline('a Paperclip call', jobStart, clock.now);
      return originalCreate(input);
    };
    await runScheduledJob(harness, undefined, A);
    assert.equal(readSyncState(harness, A).status, 'success');
    // A used 70 s, so B starts with 170 s left (the reserve is 120 s): three 70 s items start inside the job.
    assert.equal(readSyncState(harness, B).status, 'partial', 'company B had only what was left of the job budget');
    assert.equal(created.length, 4, 'A took 1 creation, B 3, then the job budget was spent');
    clock.now += 60_000;
    jobStart = clock.now;
    await runScheduledJob(harness, new Date(clock.now + 24 * 60 * 60_000).toISOString(), B);
    assert.equal(readSyncState(harness, B).status, 'success', JSON.stringify(readSyncState(harness, B)));
    assert.equal(new Set(created).size, 5, 'every issue of both companies was created exactly once');
  });
});

test('a later company with less than the reserve of the job budget left is not started and is reported as deferred', async () => {
  assert.equal(SYNC_LATER_COMPANY_MIN_RESERVE_MS, SYNC_RUN_TIME_BUDGET_MS / 2);
  await withTwoCompanies(twoCompanies(3, 3), async (harness, clock, created) => {
    let jobStart = clock.now;
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      assertCallStartedInsideDeadline('a Paperclip call', jobStart, clock.now);
      return originalCreate(input);
    };
    await runScheduledJob(harness, undefined, A);
    assert.equal(readSyncState(harness, A).status, 'success');
    // A used 210 s: 30 s are left, below the 120 s reserve, so B is not started at all.
    assert.equal(created.length, 3);
    assert.equal(created.filter((title) => title.startsWith('beta')).length, 0, 'company B was not started');
    const deferred = harness.logs.filter((entry) => /deferred the remaining companies/i.test(entry.message));
    assert.equal(deferred.length, 1, 'the deferral is reported in the log');
    assert.equal(deferred[0].meta?.deferredCompanyId, B);
    assert.ok(Number(deferred[0].meta?.remainingMs) < SYNC_LATER_COMPANY_MIN_RESERVE_MS);

    clock.now += 60_000;
    jobStart = clock.now;
    await runScheduledJob(harness, undefined, A);
    assert.equal(readSyncState(harness, B).status, 'success', JSON.stringify(readSyncState(harness, B)));
    assert.equal(new Set(created).size, 6, 'every issue of both companies was created exactly once');
  });
});

test('when the first company uses up the job budget, the second company is not started and runs in a later job, after the first catch-up', async () => {
  await withTwoCompanies(twoCompanies(5, 2), async (harness, clock, created) => {
    const jobStart = clock.now;
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      assertCallStartedInsideDeadline('a Paperclip call', jobStart, clock.now);
      return originalCreate(input);
    };
    assert.equal((await runScheduledJob(harness, undefined, A)).status, 'partial');
    assert.equal(created.filter((title) => title.startsWith('beta')).length, 0, 'company B had no time left in this job');
    assert.equal(created.length, 4);

    clock.now += 60_000;
    const secondJobStart = clock.now;
    harness.ctx.issues.create = async (input) => {
      assertCallStartedInsideDeadline('a Paperclip call', secondJobStart, clock.now);
      return originalCreate(input);
    };
    assert.equal((await runScheduledJob(harness, undefined, A)).status, 'success');
    assert.equal(readSyncState(harness, B).status, 'success', JSON.stringify(readSyncState(harness, B)));
    assert.deepEqual([...created].sort(), [
      ...[1, 2, 3, 4, 5].map((n) => issueTitle('alpha', n)), ...[1, 2].map((n) => issueTitle('beta', n)),
    ].sort(), 'every issue of both companies was created exactly once');
  });
});

test('two companies keep separate checkpoints: one company finishing or stopping never changes the other', async () => {
  await withTwoCompanies(twoCompanies(6, 6), async (harness, clock) => {
    const writes: Array<{ stateKey: string; value: unknown }> = [];
    const originalSet = harness.ctx.state.set.bind(harness.ctx.state);
    harness.ctx.state.set = async (scope, value) => {
      if (scope.stateKey.startsWith(CHECKPOINT_KEY_PREFIX)) writes.push({ stateKey: scope.stateKey, value });
      return originalSet(scope, value);
    };
    const manual = async (companyId: string) => {
      await harness.performAction('sync.runNow', { companyId, waitForCompletion: true });
      clock.now += 60_000;
      return readSyncState(harness, companyId);
    };

    assert.equal((await manual(A)).status, 'partial');
    assert.equal((await manual(B)).status, 'partial');
    const both = readCheckpoints(harness, [A, B]);
    assert.equal(both[A]?.repositoryUrl, 'https://github.com/fixture/alpha');
    assert.equal(both[B]?.repositoryUrl, 'https://github.com/fixture/beta');
    assert.equal(both[A]?.lastIssueNumber, 4);
    assert.equal(both[B]?.lastIssueNumber, 4);

    // Every checkpoint write is one company's single checkpoint under that company's own key.
    assert.ok(writes.length > 0);
    for (const write of writes) {
      const checkpoint = write.value as { repositoryUrl?: string };
      assert.ok(typeof checkpoint.repositoryUrl === 'string', `not a single checkpoint: ${JSON.stringify(write.value)}`);
      assert.ok(write.stateKey.endsWith(checkpoint.repositoryUrl!.includes('alpha') ? `:${A}` : `:${B}`), write.stateKey);
    }

    assert.equal((await manual(A)).status, 'success');
    assert.equal(readCheckpoints(harness, [A, B])[A], undefined);
    assert.equal(readCheckpoints(harness, [A, B])[B]?.lastIssueNumber, 4, 'A finishing left B\'s checkpoint alone');
    assert.equal((await manual(B)).status, 'success');
    assert.equal((await importedPaperclipTitles(harness, A)).length, 6);
    assert.equal((await importedPaperclipTitles(harness, B)).length, 6);
  });
});

test('resume helpers: position, groups after a checkpoint, and the first-item guard of the budget', async () => {
  const checkpoint = { repositoryUrl: 'https://github.com/o/b', phase: 'sync' as const, savedAt: '' };
  assert.deepEqual(
    resolveResumePosition(checkpoint, ['https://github.com/o/a', 'https://github.com/o/b']),
    { kind: 'repository', index: 1, resumeItems: true }
  );
  assert.deepEqual(resolveResumePosition(checkpoint, ['https://github.com/o/a']), { kind: 'none' });
  assert.deepEqual(resolveResumePosition({ ...checkpoint, phase: 'external-issues' }, []), { kind: 'external' });

  // One repository mapped twice: the checkpoint's mapping, not the first URL match, is resumed.
  const dup = 'https://github.com/o/dup';
  const urls = ['https://github.com/o/a', dup, dup];
  const ids = ['a', 'dup-1', 'dup-2'];
  const inSecond = { repositoryUrl: dup, mappingId: 'dup-2', phase: 'import' as const, lastIssueId: 7, savedAt: '' };
  assert.deepEqual(resolveResumePosition(inSecond, urls, ids), { kind: 'repository', index: 2, resumeItems: true });
  assert.deepEqual(
    resolveResumePosition({ ...inSecond, mappingId: 'dup-1' }, urls, ids),
    { kind: 'repository', index: 1, resumeItems: true }
  );
  // The named mapping is gone, or now names another repository: start that repository's first mapping afresh.
  assert.deepEqual(
    resolveResumePosition({ ...inSecond, mappingId: 'removed' }, urls, ids),
    { kind: 'repository', index: 1, resumeItems: false }
  );
  assert.deepEqual(
    resolveResumePosition(inSecond, urls, ['a', 'dup-1', 'other']),
    { kind: 'repository', index: 1, resumeItems: false }
  );
  assert.deepEqual(
    resolveResumePosition(inSecond, ['https://github.com/o/a', dup, 'https://github.com/o/moved'], ids),
    { kind: 'repository', index: 1, resumeItems: false }
  );
  // A checkpoint of an older version has no mapping: its cursor is applied only when the repository is mapped once.
  const { mappingId: _unused, ...legacy } = inSecond;
  assert.deepEqual(resolveResumePosition(legacy, urls, ids), { kind: 'repository', index: 1, resumeItems: false });
  assert.deepEqual(
    resolveResumePosition(legacy, ['https://github.com/o/a', dup], ['a', 'dup-1']),
    { kind: 'repository', index: 1, resumeItems: true }
  );

  const seen: string[] = [];
  await runGroupsAfterCheckpoint({
    groups: [['g1', [1]], ['g2', [2]], ['g3', [3]]],
    afterKey: 'g1', assertNotStopped: async () => undefined,
    run: async (key) => { seen.push(key); }, onGroupDone: (key) => seen.push(`done:${key}`),
  });
  assert.deepEqual(seen, ['g2', 'done:g2', 'g3', 'done:g3']);

  const budget = new SyncRunBudget(0);
  assert.doesNotThrow(() => budget.throwIfExhausted(), 'a run that did nothing yet is never stopped');
  budget.noteProgress();
  assert.throws(() => budget.throwIfExhausted(), /time budget/);
  const resumedRun = budget.forRun();
  assert.doesNotThrow(() => resumedRun.throwIfExhausted(), 'each run of a job guards its own first item');
  resumedRun.noteProgress();
  assert.throws(() => resumedRun.throwIfExhausted(), /time budget/);
});
