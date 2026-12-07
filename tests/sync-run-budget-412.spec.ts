import { strict as assert } from 'node:assert';
import test from 'node:test';
import { SYNC_RUN_TIME_BUDGET_MS } from '../src/sync-run-budget.ts';
import type plugin from '../src/worker.ts';
import {
  CHECKPOINT_KEY_PREFIX, HOST_JOB_DEADLINE_MS, REGISTRY_SCOPE, createHarness, githubFixture, installClock,
  installHostScopeModel, issueTitle, readCheckpoints, readSyncState, scopeErrorFor,
  type CheckpointView, type Harness, type HostCall, type HostInvocation, type HostRunOptions, type HostScopeModel,
  type SyncStateView
} from './sync-budget-fixture.ts';

// A 412 issue backlog against a host that models invocation scopes: every delivered job gets a fresh scope
// that ends 5 minutes after the delivery, and a call made with an expired, dropped or earlier invocation's
// scope fails with the host's scope error. Each Paperclip issue creation costs 2.3 seconds of fake time, so
// a 4 minute budget covers about 105 creations and the backlog needs 4 invocations.

const COMPANY = 'company-412';
const ISSUE_COUNT = 412;
const REPO = { slug: 'large', issueCount: ISSUE_COUNT };
const CREATE_MS = 2_300;
const DAY = 24 * 60 * 60_000;
const MAX_RUNS = 14;
const CHECKPOINT_KEY = `${CHECKPOINT_KEY_PREFIX}:${COMPANY}`;
const REGISTRY_KEY = REGISTRY_SCOPE.stateKey;
const ALL_TITLES = Array.from({ length: ISSUE_COUNT }, (_, index) => issueTitle(REPO.slug, index + 1));
// The budget is checked before each item, so the item in flight when it runs out finishes after it: the
// latest call of a run starts at most one item after the budget. The margin left to the host deadline is
// the minute between budget and deadline, less that one item.
const SAFETY_MARGIN_MS = HOST_JOB_DEADLINE_MS - SYNC_RUN_TIME_BUDGET_MS - CREATE_MS;

interface RunRecord {
  invocation: HostInvocation;
  error?: unknown;
  state: SyncStateView;
  checkpoint: CheckpointView | undefined;
}

interface Scenario {
  harness: Harness;
  host: HostScopeModel;
  clock: ReturnType<typeof installClock>;
  /** Hooks of the test itself, composed with the scenario's own checks. */
  hooks: {
    before?: (call: HostCall, invocation: HostInvocation) => unknown;
    after?: (call: HostCall, invocation: HostInvocation, result: unknown) => unknown;
  };
  /** Every checkpoint write that named an issue whose registry entry was not saved yet. */
  aheadOfRegistry: string[];
  nextScheduledAt(): string;
}

function stateKeyOf(call: HostCall): string | undefined {
  return (call.args[0] as { stateKey?: string } | undefined)?.stateKey;
}

function isStateWrite(call: HostCall, stateKey: string): boolean {
  return call.method === 'state.set' && stateKeyOf(call) === stateKey;
}

function registeredNumbers(harness: Harness): number[] {
  return ((harness.getState(REGISTRY_SCOPE) ?? []) as Array<{ githubIssueNumber: number }>).map((entry) => entry.githubIssueNumber);
}

function createdTitles(host: HostScopeModel, invocations: HostInvocation[] = host.invocations): string[] {
  return invocations.flatMap((invocation) => invocation.calls)
    .filter((call) => call.method === 'issues.create')
    .map((call) => String((call.args[0] as { title?: unknown }).title));
}

function numberOfTitle(title: string): number {
  return Number(title.split(' ').pop());
}

async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = githubFixture([REPO]);
  const clock = installClock();
  try {
    const harness = await createHarness([{ companyId: COMPANY, projectId: 'project-412', repo: REPO }]);
    // Each scenario runs its own worker instance: a killed one stays stuck, as a dead process would.
    await startWorkerProcess(harness);
    const host = installHostScopeModel(harness, clock, { 'issues.create': CREATE_MS });
    let scheduled = 0;
    const scenario: Scenario = {
      harness, host, clock, hooks: {}, aheadOfRegistry: [],
      nextScheduledAt: () => new Date(clock.now + (scheduled += 1) * DAY).toISOString(),
    };
    host.beforeCall = (call, invocation) => scenario.hooks.before?.(call, invocation);
    host.afterCall = async (call, invocation, result) => {
      if (isStateWrite(call, CHECKPOINT_KEY)) {
        // Never ahead of the registry: every issue the saved checkpoint calls done has its saved entry.
        const saved = call.args[1] as CheckpointView;
        const registered = new Set(registeredNumbers(harness));
        const doneThrough = saved.phase === 'import' ? saved.lastIssueNumber ?? 0 : ISSUE_COUNT;
        for (let number = 1; number <= doneThrough; number += 1) {
          if (!registered.has(number)) {
            scenario.aheadOfRegistry.push(`${saved.phase} checkpoint at issue ${saved.lastIssueNumber} before issue ${number} was registered`);
            break;
          }
        }
      }
      await scenario.hooks.after?.(call, invocation, result);
    };
    await body(scenario);
  } finally {
    clock.restore();
    globalThis.fetch = originalFetch;
  }
}

function record(scenario: Scenario, invocation: HostInvocation, error?: unknown): RunRecord {
  const run: RunRecord = {
    invocation, error, state: readSyncState(scenario.harness),
    checkpoint: readCheckpoints(scenario.harness, [COMPANY])[COMPANY],
  };
  scenario.clock.now += 60_000;
  return run;
}

async function deliver(scenario: Scenario, options: HostRunOptions = {}): Promise<RunRecord> {
  const result = await scenario.host.runScheduled({ scheduledAt: scenario.nextScheduledAt(), ...options });
  return record(scenario, result.invocation, result.error);
}

async function deliverUntilSuccess(scenario: Scenario): Promise<RunRecord[]> {
  const runs: RunRecord[] = [];
  for (let attempt = 0; attempt < MAX_RUNS; attempt += 1) {
    const run = await deliver(scenario);
    runs.push(run);
    if (run.state.status === 'success') return runs;
  }
  assert.fail(`the backlog did not finish in ${MAX_RUNS} runs: ${JSON.stringify(runs.map((run) => run.state))}`);
}

/** Every GitHub issue is in Paperclip exactly once, registered, and the cycle's checkpoint is gone. */
async function assertBacklogImportedOnce(scenario: Scenario): Promise<void> {
  const { harness, host } = scenario;
  const created = createdTitles(host);
  const duplicates = created.filter((title, index) => created.indexOf(title) !== index);
  assert.deepEqual(duplicates, [], 'a GitHub issue was created in Paperclip more than once');
  const issues = await harness.ctx.issues.list({ companyId: COMPANY });
  assert.equal(issues.length, ISSUE_COUNT, 'Paperclip holds one issue per GitHub issue');
  assert.deepEqual(issues.map((issue) => issue.title).sort(), [...ALL_TITLES].sort(), 'no GitHub issue was skipped');
  const registry = (harness.getState(REGISTRY_SCOPE) ?? []) as Array<{ githubIssueNumber: number; paperclipIssueId: string }>;
  assert.equal(registry.length, ISSUE_COUNT, 'the import registry holds one entry per GitHub issue');
  assert.equal(new Set(registry.map((entry) => entry.githubIssueNumber)).size, ISSUE_COUNT);
  const titleById = new Map(issues.map((issue) => [issue.id, issue.title]));
  for (const entry of registry) {
    assert.equal(
      titleById.get(entry.paperclipIssueId), issueTitle(REPO.slug, entry.githubIssueNumber),
      `registry entry ${entry.githubIssueNumber} points at its own Paperclip issue`
    );
  }
  assert.equal(readCheckpoints(harness, [COMPANY])[COMPANY], undefined, 'the finished cycle cleared its checkpoint');
  assert.deepEqual(scenario.aheadOfRegistry, [], 'a checkpoint was saved ahead of the import registry');
}

/**
 * Starts a worker process on the host: a fresh worker module instance (its in-memory state is its own), set
 * up against the shared host state. Called again after a kill, it is the restarted process.
 */
let workerInstance = 0;
async function startWorkerProcess(harness: Harness): Promise<void> {
  workerInstance += 1;
  const fresh = await import(new URL(`../src/worker.ts?instance=${workerInstance}`, import.meta.url).href) as { default: typeof plugin };
  await fresh.default.definition.setup(harness.ctx);
}

const never = () => new Promise<never>(() => undefined);

test('a 412 issue backlog spans several scheduled invocations, each ending well before its host deadline, and imports every issue once', async (t) => {
  await withScenario(async (scenario) => {
    const runs = await deliverUntilSuccess(scenario);
    const statuses = runs.map((run) => run.state.status);
    t.diagnostic(`statuses ${statuses.join(',')}; checkpoints ${runs.map((run) => run.checkpoint?.lastIssueNumber ?? '-').join(',')}`);
    t.diagnostic(`margins to the host deadline (ms) ${runs.map(({ invocation }) => invocation.deadline - invocation.calls[invocation.calls.length - 1].at).join(',')}`);
    assert.ok(runs.length >= 3, `the backlog needed several invocations, not ${runs.length}`);
    assert.deepEqual(statuses, [...statuses.slice(0, -1).map(() => 'partial'), 'success'], JSON.stringify(statuses));

    for (const { invocation } of runs) {
      assert.deepEqual(invocation.refused, [], `invocation ${invocation.id} made a call the host refused`);
      const lastCall = invocation.calls[invocation.calls.length - 1];
      assert.ok(lastCall, `invocation ${invocation.id} made host calls`);
      const margin = invocation.deadline - lastCall.at;
      assert.ok(
        margin >= SAFETY_MARGIN_MS,
        `invocation ${invocation.id} made its last call (${lastCall.method}) ${margin} ms before its host deadline`
      );
    }

    const created = createdTitles(scenario.host);
    assert.equal(created.length, ISSUE_COUNT);
    assert.equal(new Set(created).size, ISSUE_COUNT);
    await assertBacklogImportedOnce(scenario);

    // The checkpoint moves forward with every partial run and stays inside the repository's import phase.
    const positions = runs.slice(0, -1).map((run) => run.checkpoint?.lastIssueNumber ?? 0);
    for (const [index, position] of positions.entries()) {
      assert.equal(runs[index].checkpoint?.phase, 'import');
      assert.ok(position > (positions[index - 1] ?? 0), `the checkpoint did not advance: ${positions}`);
    }
    assert.ok(positions[positions.length - 1] < ISSUE_COUNT);
  });
});

test('every invocation calls the host only with its own fresh scope, and a run after a killed invocation resumes from the durable checkpoint', async () => {
  await withScenario(async (scenario) => {
    const { harness, host } = scenario;
    const first = await deliver(scenario);
    assert.equal(first.state.status, 'partial');
    const firstStop = first.checkpoint?.lastIssueNumber ?? 0;

    // The worker process dies in the middle of the second invocation: its 20th creation never returns.
    let creates = 0;
    let killed!: () => void;
    const killedSignal = new Promise<void>((resolve) => { killed = resolve; });
    scenario.hooks.after = (call) => {
      if (call.method !== 'issues.create' || (creates += 1) !== 20) return undefined;
      killed();
      return never();
    };
    const second = host.startScheduled({ scheduledAt: scenario.nextScheduledAt() });
    await killedSignal;
    host.abandon(second.invocation);
    scenario.hooks.after = undefined;
    assert.equal(
      readCheckpoints(harness, [COMPANY])[COMPANY]?.lastIssueNumber, firstStop + 19,
      'the durable checkpoint names the last fully saved issue'
    );
    scenario.clock.now += 60_000;

    await startWorkerProcess(harness);
    const afterKill = await deliverUntilSuccess(scenario);
    await assertBacklogImportedOnce(scenario);

    // The killed issue (created, not yet registered) is found again rather than created twice, and the
    // first creation after the kill is the issue after it: the resumed runs started at the durable checkpoint.
    const killedIssue = firstStop + 20;
    assert.deepEqual(
      createdTitles(host, afterKill.map((run) => run.invocation)).map(numberOfTitle),
      Array.from({ length: ISSUE_COUNT - killedIssue }, (_, index) => killedIssue + 1 + index),
      'the runs after the kill created exactly the issues after the killed one, in order'
    );

    // Fresh scopes: every call carried the scope of the invocation the host was running at that moment,
    // never an earlier invocation's, and the host refused none.
    for (const invocation of host.invocations) {
      assert.deepEqual(invocation.refused.map((call) => `${call.method}:${call.reason}`), [], `invocation ${invocation.id}`);
      for (const call of invocation.calls) {
        assert.equal(call.scopeId, call.latestActiveId, `${call.method} of invocation ${invocation.id} carried a stale scope`);
      }
    }
    assert.ok(afterKill.every((run) => run.invocation.calls.length > 0), 'every later invocation made its own calls');
  });
});

type CrashBoundary = 'after-create' | 'after-link' | 'after-registry' | 'checkpoint-write';
type CrashMode = 'scope-drop' | 'kill';

/** The crash hits the 10th issue the second invocation imports. */
const CRASH_ISSUE_OF_SECOND_RUN = 10;

/**
 * Arms a crash at one persistence boundary of an issue import: right after `issues.create` returned, after
 * the issue link was saved, after the import registry write returned, or on the checkpoint write itself (which
 * then does not land). `scope-drop`: the host drops the scope, so that call and every later call fail with the
 * scope error. `kill`: the worker process dies there, nothing after it runs.
 */
function armCrash(scenario: Scenario, boundary: CrashBoundary, mode: CrashMode) {
  const crash = { invocation: undefined as HostInvocation | undefined, issueNumber: 0 };
  let signal!: () => void;
  const fired = new Promise<void>((resolve) => { signal = resolve; });
  let armed = false;
  let creates = 0;
  const fire = (call: HostCall, invocation: HostInvocation): unknown => {
    scenario.hooks.before = undefined;
    scenario.hooks.after = undefined;
    crash.invocation = invocation;
    signal();
    if (mode === 'kill') return never();
    scenario.host.dropScope(invocation);
    throw scopeErrorFor(call.method);
  };
  scenario.hooks.after = (call, invocation) => {
    if (invocation.id !== 2) return undefined;
    if (call.method === 'issues.create' && (creates += 1) === CRASH_ISSUE_OF_SECOND_RUN) {
      armed = true;
      crash.issueNumber = numberOfTitle(String((call.args[0] as { title?: unknown }).title));
      return boundary === 'after-create' ? fire(call, invocation) : undefined;
    }
    if (armed && boundary === 'after-link' && call.method === 'entities.upsert'
      && (call.args[0] as { entityType?: string }).entityType === 'paperclip-github-plugin.issue-link') {
      return fire(call, invocation);
    }
    if (armed && boundary === 'after-registry' && isStateWrite(call, REGISTRY_KEY)) {
      return fire(call, invocation);
    }
    return undefined;
  };
  scenario.hooks.before = (call, invocation) => {
    if (armed && invocation.id === 2 && boundary === 'checkpoint-write' && isStateWrite(call, CHECKPOINT_KEY)) {
      return fire(call, invocation);
    }
    return undefined;
  };
  return { crash, fired };
}

for (const mode of ['scope-drop', 'kill'] as const) {
  for (const boundary of ['after-create', 'after-link', 'after-registry', 'checkpoint-write'] as const) {
    test(`a crash (${mode}) at the ${boundary} boundary of an issue in an early invocation loses no issue and duplicates none`, async (t) => {
      await withScenario(async (scenario) => {
        const { harness, host } = scenario;
        const first = await deliver(scenario);
        assert.equal(first.state.status, 'partial');
        const firstStop = first.checkpoint?.lastIssueNumber ?? 0;

        const { crash, fired } = armCrash(scenario, boundary, mode);
        const second = host.startScheduled({ scheduledAt: scenario.nextScheduledAt() });
        if (mode === 'kill') {
          await fired;
          host.abandon(second.invocation);
          record(scenario, second.invocation);
          await startWorkerProcess(harness);
        } else {
          const settled = await second.settled;
          record(scenario, settled.invocation, settled.error);
        }
        assert.equal(crash.invocation, second.invocation, 'the crash fired in the second invocation');
        assert.equal(crash.issueNumber, firstStop + CRASH_ISSUE_OF_SECOND_RUN);

        // The run stopped at once: no issue was created after the crash, and the few final saves the worker
        // still tried were refused (it did not go on to fail every remaining issue).
        assert.equal(createdTitles(host, [second.invocation]).length, CRASH_ISSUE_OF_SECOND_RUN, 'no issue was created after the crash');
        const refused = second.invocation.refused.map((call) => call.method);
        t.diagnostic(`calls refused after the crash: ${refused.join(',') || 'none'}`);
        assert.ok(refused.length <= 10, `the run kept calling the host after the crash: ${refused}`);
        assert.ok(!refused.some((method) => method.startsWith('issues.')), `the run moved on to another issue: ${refused}`);

        // What survived is consistent: the durable checkpoint is the last issue fully saved before the crash.
        assert.equal(
          readCheckpoints(harness, [COMPANY])[COMPANY]?.lastIssueNumber, crash.issueNumber - 1,
          'the crashed issue is not marked done'
        );
        assert.equal(
          registeredNumbers(harness).includes(crash.issueNumber),
          boundary === 'after-registry' || boundary === 'checkpoint-write',
          'the registry holds the crashed issue exactly when its registry write landed'
        );

        await deliverUntilSuccess(scenario);
        await assertBacklogImportedOnce(scenario);
      });
    });
  }
}

test('the same scheduled job delivered twice at once, then retried after a host error, imports every issue once', async () => {
  await withScenario(async (scenario) => {
    const { host } = scenario;
    assert.equal((await deliver(scenario)).state.status, 'partial');

    // Duplicate delivery: the host delivers one scheduled job twice, concurrently, each with its own scope.
    const scheduledAt = scenario.nextScheduledAt();
    const deliveries = [host.startScheduled({ scheduledAt }), host.startScheduled({ scheduledAt })];
    const both = await Promise.all(deliveries.map((delivery) => delivery.settled));
    for (const settled of both) record(scenario, settled.invocation, settled.error);
    const createdByEach = both.map((settled) => createdTitles(host, [settled.invocation]).length);
    assert.ok(createdByEach.includes(0) && createdByEach.some((count) => count > 0), `exactly one delivery imports: ${createdByEach}`);

    // Retry after a host error: the delivery loses its scope after five creations, then the host retries it.
    let creates = 0;
    scenario.hooks.after = (call, invocation) => {
      if (call.method !== 'issues.create' || (creates += 1) !== 5) return undefined;
      scenario.hooks.after = undefined;
      host.dropScope(invocation);
      return undefined;
    };
    const retriedAt = scenario.nextScheduledAt();
    const failed = await deliver(scenario, { scheduledAt: retriedAt });
    assert.equal(createdTitles(host, [failed.invocation]).length, 5);
    assert.ok(failed.invocation.refused.length > 0, 'the host error reached the run');
    await deliver(scenario, { scheduledAt: retriedAt, trigger: 'retry' });

    await deliverUntilSuccess(scenario);
    await assertBacklogImportedOnce(scenario);
  });
});

test('a budget stop in the middle of the repository loses no work, and the run after the finished cycle starts fresh and creates nothing', async () => {
  await withScenario(async (scenario) => {
    const { harness, host } = scenario;
    const first = await deliver(scenario);
    assert.equal(first.state.status, 'partial');
    const stoppedAt = first.checkpoint?.lastIssueNumber ?? 0;
    assert.ok(stoppedAt > 0 && stoppedAt < ISSUE_COUNT, `the first run stopped inside the repository, at ${stoppedAt}`);
    const doneThrough = Array.from({ length: stoppedAt }, (_, index) => index + 1);
    assert.deepEqual(createdTitles(host).map(numberOfTitle), doneThrough, 'the first run created issues 1 to the checkpoint, in order');
    assert.deepEqual([...registeredNumbers(harness)].sort((a, b) => a - b), doneThrough, 'every created issue is registered');
    assert.equal((await harness.ctx.issues.list({ companyId: COMPANY })).length, stoppedAt);
    assert.equal(first.state.createdIssuesCount, stoppedAt);

    await deliverUntilSuccess(scenario);
    await assertBacklogImportedOnce(scenario);

    // A later normal run starts from the beginning (no checkpoint) and has nothing left to create.
    const checkpointReads: unknown[] = [];
    scenario.hooks.after = (call, _invocation, result) => {
      if (call.method === 'state.get' && stateKeyOf(call) === CHECKPOINT_KEY) checkpointReads.push(result);
    };
    const rerun = await deliver(scenario);
    assert.deepEqual(checkpointReads, [null], 'the re-run found no checkpoint to resume from');
    assert.equal(rerun.state.status, 'success', JSON.stringify(rerun.state));
    assert.equal(rerun.state.createdIssuesCount, 0);
    assert.equal(rerun.state.skippedIssuesCount, ISSUE_COUNT, 'the re-run went over every issue');
    assert.equal(createdTitles(host, [rerun.invocation]).length, 0);
    await assertBacklogImportedOnce(scenario);
  });
});
