import { strict as assert } from 'node:assert';
import test, { mock } from 'node:test';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import manifest from '../src/manifest.ts';
import plugin from '../src/worker.ts';

// Behavior contract for the per-run time budget, the resume checkpoint, and the scope-expiry stop.
// Deliberately imports nothing new from src, so the same file also runs against code without the fix.

const COMPANY_ID = 'company-budget';
const PROJECT_ID = 'project-budget';
const ISSUE_COUNT = 10;
const SETTINGS_SCOPE = { scopeKind: 'instance' as const, stateKey: 'paperclip-github-plugin-settings' };
const CHECKPOINT_SCOPE = { scopeKind: 'instance' as const, stateKey: 'paperclip-github-plugin-sync-checkpoint' };
const SCOPE_ERROR = 'Plugin "github-sync" is not allowed to perform "issues.get": '
  + 'the worker referenced a missing, expired, or unknown invocation scope';

type SyncStateView = {
  status: string;
  message?: string;
  createdIssuesCount?: number;
  erroredIssuesCount?: number;
};

async function createHarness() {
  const harness = createTestHarness({
    manifest,
    config: { githubTokenRef: 'github-token-ref' },
  });
  await plugin.definition.setup(harness.ctx);
  await harness.performAction('settings.saveRegistration', {
    companyId: COMPANY_ID,
    mappings: [{
      id: 'big', companyId: COMPANY_ID, paperclipProjectId: PROJECT_ID,
      paperclipProjectName: 'Big', repositoryUrl: 'fixture/big',
    }],
    advancedSettings: { defaultStatus: 'backlog', ignoredIssueAuthorUsernames: [] },
  });
  return harness;
}

function githubFixture(issueCount: number): typeof fetch {
  const issues = Array.from({ length: issueCount }, (_, index) => ({
    id: 5001 + index, number: index + 1, title: `Synthetic issue ${index + 1}`, body: 'Synthetic body',
    html_url: `https://github.com/fixture/big/issues/${index + 1}`, state: 'open', comments: 0,
  }));
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/graphql') {
      const { query, variables } = JSON.parse(String(init?.body));
      const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
      if (String(query).includes('query GitHubIssueStatusSnapshot')) {
        return Response.json({ data: { repository: { issue: {
          number: variables.issueNumber, state: 'OPEN', stateReason: null, comments: { totalCount: 0 },
          closedByPullRequestsReferences: empty,
        } } } });
      }
      if (String(query).includes('query GitHubRepositoryOpenIssueLinkedPullRequests')) {
        return Response.json({ data: { repository: { issues: { ...empty, nodes: [] } } } });
      }
      throw new Error(`Unexpected GraphQL query: ${query}`);
    }
    if (url.pathname === '/repos/fixture/big/issues') {
      return new Response(JSON.stringify(issues), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
}

function readSyncState(harness: Awaited<ReturnType<typeof createHarness>>): SyncStateView {
  const settings = harness.getState(SETTINGS_SCOPE) as { syncState: SyncStateView } | undefined;
  assert.ok(settings, 'settings state is saved');
  return settings.syncState;
}

async function runScheduledJob(harness: Awaited<ReturnType<typeof createHarness>>, scheduledAt?: string) {
  await harness.runJob('sync.github-issues', { trigger: 'schedule', ...(scheduledAt ? { scheduledAt } : {}) });
  return readSyncState(harness);
}

test('a run that exceeds its time budget stops before it, then resumes from the checkpoint and imports every issue once', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(ISSUE_COUNT);
  // Each Paperclip issue creation costs 70 seconds of (fake) run time, so one run fits 4 of them
  // inside the default budget of about 4 minutes and would need 700 seconds for all 10.
  let fakeNow = Date.parse('2026-11-30T10:00:00.000Z');
  const clock = mock.method(Date, 'now', () => fakeNow);
  try {
    const harness = await createHarness();
    const createdTitles: string[] = [];
    let runStartFakeNow = fakeNow;
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      const elapsedBeforeCreate = fakeNow - runStartFakeNow;
      assert.ok(
        elapsedBeforeCreate < 5 * 60_000,
        `a Paperclip call started ${elapsedBeforeCreate} ms into a run, past the 5 minute host job deadline`
      );
      fakeNow += 70_000;
      createdTitles.push(String((input as { title?: unknown }).title));
      return originalCreate(input);
    };

    const states: SyncStateView[] = [];
    for (let run = 0; run < 6; run += 1) {
      runStartFakeNow = fakeNow;
      states.push(await runScheduledJob(harness));
      fakeNow += 60_000;
      if (states[states.length - 1].status === 'success') {
        break;
      }
    }

    const statuses = states.map((state) => state.status);
    assert.deepEqual(statuses, ['partial', 'partial', 'success'], JSON.stringify(states));
    assert.deepEqual(states.map((state) => state.createdIssuesCount), [4, 4, 2]);
    for (const state of states) {
      assert.equal(state.erroredIssuesCount ?? 0, 0, JSON.stringify(state));
    }
    assert.match(states[0].message ?? '', /time budget/i);

    // Every GitHub issue was imported exactly once over the several runs.
    const paperclipIssues = await harness.ctx.issues.list({ companyId: COMPANY_ID });
    assert.equal(paperclipIssues.length, ISSUE_COUNT);
    assert.equal(createdTitles.length, ISSUE_COUNT);
    assert.equal(new Set(createdTitles).size, ISSUE_COUNT, 'no GitHub issue was created twice');
    assert.equal(new Set(paperclipIssues.map((issue) => issue.id)).size, ISSUE_COUNT);

    // The finished import cleared the checkpoint; a further run starts fresh and creates nothing.
    const checkpoints = (harness.getState(CHECKPOINT_SCOPE) ?? {}) as Record<string, unknown>;
    assert.deepEqual(Object.keys(checkpoints), []);
    runStartFakeNow = fakeNow;
    const finalState = await runScheduledJob(harness);
    assert.equal(finalState.status, 'success');
    assert.equal((await harness.ctx.issues.list({ companyId: COMPANY_ID })).length, ISSUE_COUNT);
  } finally {
    clock.mock.restore();
    globalThis.fetch = originalFetch;
  }
});

test('a partial run saves the repository and the last fully processed issue in plugin state', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(ISSUE_COUNT);
  let fakeNow = Date.parse('2026-11-30T10:00:00.000Z');
  const clock = mock.method(Date, 'now', () => fakeNow);
  try {
    const harness = await createHarness();
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    harness.ctx.issues.create = async (input) => {
      fakeNow += 70_000;
      return originalCreate(input);
    };

    const state = await runScheduledJob(harness);
    assert.equal(state.status, 'partial', JSON.stringify(state));

    const checkpoints = harness.getState(CHECKPOINT_SCOPE) as Record<string, {
      repositoryUrl: string; phase: string; lastIssueNumber?: number;
    }>;
    const saved = Object.values(checkpoints ?? {});
    assert.equal(saved.length, 1);
    assert.equal(saved[0].repositoryUrl, 'https://github.com/fixture/big');
    assert.equal(saved[0].phase, 'import');
    assert.equal(saved[0].lastIssueNumber, 4);
  } finally {
    clock.mock.restore();
    globalThis.fetch = originalFetch;
  }
});

test('the first invocation-scope error stops the run at once instead of failing every remaining issue', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(ISSUE_COUNT);
  try {
    const harness = await createHarness();
    const firstState = await runScheduledJob(harness);
    assert.equal(firstState.status, 'success', JSON.stringify(firstState));
    assert.equal(firstState.createdIssuesCount, ISSUE_COUNT);

    // From here on the host has dropped the run's scope: every Paperclip read is rejected.
    let scopeErrors = 0;
    const originalGet = harness.ctx.issues.get.bind(harness.ctx.issues);
    harness.ctx.issues.get = async () => {
      scopeErrors += 1;
      throw new Error(SCOPE_ERROR);
    };
    const nextDay = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const failedState = await runScheduledJob(harness, nextDay);

    assert.equal(scopeErrors, 1, 'the run kept calling Paperclip after the first scope error');
    assert.equal(failedState.status, 'error', JSON.stringify(failedState));
    assert.ok((failedState.erroredIssuesCount ?? 0) <= 1, JSON.stringify(failedState));
    assert.match(failedState.message ?? '', /invocation scope/i);
    assert.equal((await harness.ctx.issues.list({ companyId: COMPANY_ID })).length, ISSUE_COUNT);

    // The next run, with a healthy host, picks the work up again without creating duplicates.
    harness.ctx.issues.get = originalGet;
    const recoveredState = await runScheduledJob(harness, new Date(Date.now() + 48 * 60 * 60_000).toISOString());
    assert.equal(recoveredState.status, 'success', JSON.stringify(recoveredState));
    assert.equal(recoveredState.createdIssuesCount, 0);
    assert.equal((await harness.ctx.issues.list({ companyId: COMPANY_ID })).length, ISSUE_COUNT);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a scope error in the middle of an import stops that run at its first occurrence, keeps the checkpoint, and the next run finishes without duplicates', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(ISSUE_COUNT);
  try {
    const harness = await createHarness();
    const originalCreate = harness.ctx.issues.create.bind(harness.ctx.issues);
    let createCalls = 0;
    let scopeLost = true;
    harness.ctx.issues.create = async (input) => {
      createCalls += 1;
      if (scopeLost && createCalls >= 3) {
        throw new Error(SCOPE_ERROR.replace('issues.get', 'issues.create'));
      }
      return originalCreate(input);
    };

    const failedState = await runScheduledJob(harness);
    assert.equal(createCalls, 3, 'the run kept calling Paperclip after the first scope error');
    assert.equal(failedState.status, 'error', JSON.stringify(failedState));
    assert.ok((failedState.erroredIssuesCount ?? 0) <= 1, JSON.stringify(failedState));
    assert.match(failedState.message ?? '', /invocation scope/i);
    assert.equal((await harness.ctx.issues.list({ companyId: COMPANY_ID })).length, 2);

    const checkpoints = harness.getState(CHECKPOINT_SCOPE) as Record<string, { lastIssueNumber?: number }>;
    assert.equal(Object.values(checkpoints ?? {})[0]?.lastIssueNumber, 2, 'the failed issue is not marked processed');

    // A healthy host on the next run: it resumes after issue 2 and imports each remaining issue once.
    scopeLost = false;
    const recoveredState = await runScheduledJob(harness, new Date(Date.now() + 24 * 60 * 60_000).toISOString());
    assert.equal(recoveredState.status, 'success', JSON.stringify(recoveredState));
    assert.equal(recoveredState.createdIssuesCount, ISSUE_COUNT - 2);
    const issues = await harness.ctx.issues.list({ companyId: COMPANY_ID });
    assert.equal(issues.length, ISSUE_COUNT);
    assert.equal(new Set(issues.map((issue) => issue.title)).size, ISSUE_COUNT);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a run that finishes inside its budget leaves no checkpoint behind', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture(ISSUE_COUNT);
  try {
    const harness = await createHarness();
    const state = await runScheduledJob(harness);
    assert.equal(state.status, 'success', JSON.stringify(state));
    assert.equal(state.createdIssuesCount, ISSUE_COUNT);
    const checkpoints = (harness.getState(CHECKPOINT_SCOPE) ?? {}) as Record<string, unknown>;
    assert.deepEqual(Object.keys(checkpoints), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
