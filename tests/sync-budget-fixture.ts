import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mock } from 'node:test';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import manifest from '../src/manifest.ts';
import plugin from '../src/worker.ts';

// Shared fixture for the sync run budget specs: a fake GitHub with several repositories, a fake clock
// that Paperclip and GitHub calls advance, and readers for the saved sync state and checkpoints.

export type Harness = Awaited<ReturnType<typeof createHarness>>;
export type SyncStateView = {
  status: string;
  message?: string;
  createdIssuesCount?: number;
  skippedIssuesCount?: number;
  erroredIssuesCount?: number;
};

export const SETTINGS_SCOPE = { scopeKind: 'instance' as const, stateKey: 'paperclip-github-plugin-settings' };
export const REGISTRY_SCOPE = { scopeKind: 'instance' as const, stateKey: 'paperclip-github-plugin-import-registry' };
export const CHECKPOINT_KEY_PREFIX = 'paperclip-github-plugin-sync-checkpoint';
export const SCOPE_ERROR = 'Plugin "github-sync" is not allowed to perform "issues.get": '
  + 'the worker referenced a missing, expired, or unknown invocation scope';
export const HOST_JOB_DEADLINE_MS = 5 * 60_000;
// The plugin stamps `checkedAt` with the real clock (`new Date()`), which `Date.now` mocks do not move. Starting
// the fake clock at the real time keeps the due-checks of later scheduled runs independent of the calendar day.
export const START = Date.now();

export interface RepoFixture { slug: string; issueCount: number }
export interface CompanyFixture { companyId: string; projectId: string; repo: RepoFixture }
export interface FixtureHooks {
  onIssueList?: (slug: string) => void;
  onStatusSnapshot?: () => void;
  onPullFetch?: (slug: string, number: number) => void;
  onIssueGet?: (slug: string, number: number) => void;
  /** The state GitHub reports for an issue (default open), in the listing and the status snapshot. */
  issueState?: (slug: string, number: number) => 'open' | 'closed';
}

export async function createHarness(companies: CompanyFixture[]) {
  const harness = createTestHarness({ manifest, config: { githubTokenRef: 'github-token-ref' } });
  await plugin.definition.setup(harness.ctx);
  for (const { companyId, projectId, repo } of companies) {
    await harness.performAction('settings.saveRegistration', {
      companyId,
      mappings: [{
        id: repo.slug, companyId, paperclipProjectId: projectId,
        paperclipProjectName: repo.slug, repositoryUrl: `fixture/${repo.slug}`,
      }],
      advancedSettings: { defaultStatus: 'backlog', ignoredIssueAuthorUsernames: [] },
    });
  }
  return harness;
}

export function issueTitle(slug: string, number: number): string {
  return `${slug} issue ${number}`;
}

export function githubFixture(repos: RepoFixture[], hooks: FixtureHooks = {}): typeof fetch {
  const issuesBySlug = new Map(repos.map((repo, repoIndex) => [repo.slug, Array.from({ length: repo.issueCount }, (_, index) => ({
    id: 5001 + repoIndex * 1000 + index, number: index + 1, title: issueTitle(repo.slug, index + 1), body: 'Synthetic body',
    html_url: `https://github.com/fixture/${repo.slug}/issues/${index + 1}`, state: 'open', comments: 0,
  }))]));
  const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/graphql') {
      const { query, variables } = JSON.parse(String(init?.body));
      if (String(query).includes('query GitHubIssueStatusSnapshot')) {
        hooks.onStatusSnapshot?.();
        const closed = hooks.issueState?.(String(variables.repo), Number(variables.issueNumber)) === 'closed';
        return Response.json({ data: { repository: { issue: {
          number: variables.issueNumber, state: closed ? 'CLOSED' : 'OPEN', stateReason: closed ? 'COMPLETED' : null,
          comments: { totalCount: 0 }, closedByPullRequestsReferences: empty,
        } } } });
      }
      if (String(query).includes('query GitHubRepositoryOpenIssueLinkedPullRequests')) {
        return Response.json({ data: { repository: { issues: empty } } });
      }
      throw new Error(`Unexpected GraphQL query: ${query}`);
    }
    const listing = url.pathname.match(/^\/repos\/fixture\/([^/]+)\/issues$/);
    if (listing && issuesBySlug.has(listing[1])) {
      hooks.onIssueList?.(listing[1]);
      const { issueState } = hooks;
      const issues = issueState
        ? issuesBySlug.get(listing[1])!
          .map((issue) => ({ ...issue, state: issueState(listing[1], issue.number) }))
          .filter((issue) => url.searchParams.get('state') === 'all' || issue.state === 'open')
        : issuesBySlug.get(listing[1]);
      return new Response(JSON.stringify(issues), { headers: { 'content-type': 'application/json' } });
    }
    const single = url.pathname.match(/^\/repos\/fixture\/([^/]+)\/issues\/(\d+)$/);
    if (single) {
      hooks.onIssueGet?.(single[1], Number(single[2]));
      return Response.json({
        id: 90_000 + Number(single[2]), number: Number(single[2]), title: `${single[1]} issue ${single[2]}`, body: 'Synthetic body',
        html_url: `https://github.com/fixture/${single[1]}/issues/${single[2]}`, state: 'open', comments: 0,
      });
    }
    const pull = url.pathname.match(/^\/repos\/fixture\/([^/]+)\/pulls\/(\d+)$/);
    if (pull) {
      hooks.onPullFetch?.(pull[1], Number(pull[2]));
      return Response.json({
        number: Number(pull[2]), state: 'closed', merged: true, title: `Pull request ${pull[2]}`,
        html_url: `https://github.com/fixture/${pull[1]}/pull/${pull[2]}`, user: { login: 'dev' }, comments: 0, review_comments: 0,
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
}

/** A fake clock for one test: `clock.now` is what `Date.now()` returns. Restore it in `finally`. */
export function installClock() {
  const clock = { now: Date.now(), restore: () => undefined as void };
  const patch = mock.method(Date, 'now', () => clock.now);
  clock.restore = () => patch.mock.restore();
  return clock;
}

export function readSyncState(harness: Harness, companyId?: string): SyncStateView {
  const settings = harness.getState(SETTINGS_SCOPE) as {
    syncState: SyncStateView; syncStateByCompanyId?: Record<string, SyncStateView>;
  } | undefined;
  assert.ok(settings, 'settings state is saved');
  const state = companyId ? settings.syncStateByCompanyId?.[companyId] : settings.syncState;
  assert.ok(state, `sync state for ${companyId ?? 'the instance'} is saved`);
  return state;
}

export async function runScheduledJob(harness: Harness, scheduledAt?: string, companyId?: string) {
  await harness.runJob('sync.github-issues', { trigger: 'schedule', ...(scheduledAt ? { scheduledAt } : {}) });
  return readSyncState(harness, companyId);
}

export type CheckpointView = {
  repositoryUrl: string; mappingId?: string; phase: string; lastIssueNumber?: number; lastItemKey?: string; failureCount?: number;
};

/** The checkpoints in plugin state, by the company whose key they sit under. */
export function readCheckpoints(harness: Harness, companyIds: string[]): Record<string, CheckpointView | undefined> {
  return Object.fromEntries(companyIds.map((companyId) => [
    companyId,
    (harness.getState({ scopeKind: 'instance', stateKey: `${CHECKPOINT_KEY_PREFIX}:${companyId}` }) ?? undefined) as
      CheckpointView | undefined,
  ]));
}

export async function importedPaperclipTitles(harness: Harness, companyId: string): Promise<string[]> {
  return (await harness.ctx.issues.list({ companyId })).map((issue) => issue.title);
}

/** Makes every `ctx.state` call fail as a real host does once the invocation scope is gone. */
export function loseScopeForState(harness: Harness): () => void {
  const originalGet = harness.ctx.state.get.bind(harness.ctx.state);
  const originalSet = harness.ctx.state.set.bind(harness.ctx.state);
  const originalDelete = harness.ctx.state.delete.bind(harness.ctx.state);
  const reject = async () => { throw new Error(SCOPE_ERROR.replace('issues.get', 'state.set')); };
  harness.ctx.state.get = reject as typeof harness.ctx.state.get;
  harness.ctx.state.set = reject as typeof harness.ctx.state.set;
  harness.ctx.state.delete = reject as typeof harness.ctx.state.delete;
  return () => {
    harness.ctx.state.get = originalGet;
    harness.ctx.state.set = originalSet;
    harness.ctx.state.delete = originalDelete;
  };
}

/** The error a host returns for a call whose invocation scope is gone (expired, dropped, or from another invocation). */
export function scopeErrorFor(method: string): Error {
  return new Error(SCOPE_ERROR.replace('issues.get', method));
}

export interface HostCall {
  method: string;
  args: unknown[];
  at: number;
  /** The invocation whose scope the call carried (its async context). */
  scopeId: number;
  /** The most recently delivered invocation still active when the call was made. */
  latestActiveId: number | undefined;
}
export interface HostInvocation {
  id: number;
  startedAt: number;
  deadline: number;
  calls: HostCall[];
  /** Calls the host refused because the scope had expired, was dropped, or belonged to another invocation. */
  refused: Array<HostCall & { reason: 'deadline' | 'dropped' | 'stale' }>;
  dropped: boolean;
  ended: boolean;
}
export interface HostRunOptions { scheduledAt?: string; trigger?: 'schedule' | 'retry' }
export interface HostRunResult { invocation: HostInvocation; error?: unknown }
export interface HostScopeModel {
  invocations: HostInvocation[];
  /** Delivers one scheduled job in a fresh invocation scope; a rejected run is returned, not thrown. */
  runScheduled(options?: HostRunOptions): Promise<HostRunResult>;
  /** Like `runScheduled`, without waiting: the host may give up on the run with `abandon`. */
  startScheduled(options?: HostRunOptions): { invocation: HostInvocation; settled: Promise<HostRunResult> };
  /** The host gives up on an invocation (deadline or kill): its scope ends at once, whatever the worker still does. */
  abandon(invocation: HostInvocation): void;
  /** The host drops an invocation's scope (default: every active one): every later call of it fails. */
  dropScope(invocation?: HostInvocation): void;
  /** Called before a scoped call reaches the store (after the scope check); may throw to fail the call. */
  beforeCall?: (call: HostCall, invocation: HostInvocation) => unknown;
  /** Called after a scoped call returned from the store. */
  afterCall?: (call: HostCall, invocation: HostInvocation, result: unknown) => unknown;
}

const UNSCOPED_CONTEXT_KEYS = new Set([
  'logger', 'tracer', 'metrics', 'telemetry', 'manifest',
  // Registration surfaces, used at setup only.
  'jobs', 'data', 'actions', 'tools', 'launchers',
]);

/**
 * Models the host's invocation scopes. Each delivered job gets a fresh scope that ends 5 minutes (fake clock)
 * after the delivery. Like the SDK, which stamps each host call with the invocation of its async context,
 * a call carries the scope of the async context it was made in. The host refuses a call, with the
 * scope error, when that scope is past its deadline, was dropped, or its invocation is no longer active
 * (a stale scope of an earlier invocation). Calls made outside any invocation (test setup and assertions)
 * pass through. `costMs` charges fake time per admitted call, keyed by method (`issues.create`, `state.set`).
 */
export function installHostScopeModel(
  harness: Harness,
  clock: { now: number },
  costMs: Record<string, number> = {}
): HostScopeModel {
  const storage = new AsyncLocalStorage<{ scopeId: number }>();
  const active = new Set<HostInvocation>();
  const end = (invocation: HostInvocation) => {
    invocation.ended = true;
    active.delete(invocation);
  };
  const model: HostScopeModel = {
    invocations: [],
    startScheduled(options: HostRunOptions = {}) {
      const invocation: HostInvocation = {
        id: model.invocations.length + 1, startedAt: clock.now, deadline: clock.now + HOST_JOB_DEADLINE_MS,
        calls: [], refused: [], dropped: false, ended: false,
      };
      model.invocations.push(invocation);
      active.add(invocation);
      const settled = storage.run({ scopeId: invocation.id }, () => harness.runJob('sync.github-issues', {
        trigger: options.trigger ?? 'schedule', ...(options.scheduledAt ? { scheduledAt: options.scheduledAt } : {}),
      })).then(
        () => ({ invocation }),
        (error: unknown) => ({ invocation, error })
      ).finally(() => end(invocation));
      return { invocation, settled };
    },
    runScheduled(options?: HostRunOptions) {
      return model.startScheduled(options).settled;
    },
    abandon(invocation: HostInvocation) {
      invocation.dropped = true;
      end(invocation);
    },
    dropScope(invocation?: HostInvocation) {
      for (const target of invocation ? [invocation] : [...active]) target.dropped = true;
    },
  };

  const wrap = (target: Record<string, unknown>, prefix: string, depth: number) => {
    for (const key of Object.keys(target)) {
      const value = target[key];
      const method = `${prefix}.${key}`;
      if (typeof value === 'function') {
        const original = (value as (...args: unknown[]) => unknown).bind(target);
        const scoped = async (store: { scopeId: number }, args: unknown[]) => {
          const owner = model.invocations[store.scopeId - 1];
          const call: HostCall = { method, args, at: clock.now, scopeId: store.scopeId, latestActiveId: [...active].pop()?.id };
          const reason = !active.has(owner) ? 'stale' : owner.dropped ? 'dropped' : clock.now >= owner.deadline ? 'deadline' : undefined;
          if (reason) {
            owner.refused.push({ ...call, reason });
            throw scopeErrorFor(method);
          }
          owner.calls.push(call);
          clock.now += costMs[method] ?? 0;
          await model.beforeCall?.(call, owner);
          const result = await original(...args);
          await model.afterCall?.(call, owner, result);
          return result;
        };
        target[key] = (...args: unknown[]) => {
          const store = storage.getStore();
          return store ? scoped(store, args) : original(...args);
        };
      } else if (value && typeof value === 'object' && !Array.isArray(value) && depth < 2) {
        wrap(value as Record<string, unknown>, method, depth + 1);
      }
    }
  };
  for (const key of Object.keys(harness.ctx)) {
    const value = (harness.ctx as unknown as Record<string, unknown>)[key];
    if (!UNSCOPED_CONTEXT_KEYS.has(key) && value && typeof value === 'object') {
      wrap(value as Record<string, unknown>, key, 1);
    }
  }
  return model;
}

export function assertCallStartedInsideDeadline(label: string, runStartedAt: number, now: number): void {
  assert.ok(now - runStartedAt < HOST_JOB_DEADLINE_MS, `${label} started ${now - runStartedAt} ms into the host job, past the 5 minute deadline`);
}
