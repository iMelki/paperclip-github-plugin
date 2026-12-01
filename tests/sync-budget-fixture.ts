import { strict as assert } from 'node:assert';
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
        return Response.json({ data: { repository: { issue: {
          number: variables.issueNumber, state: 'OPEN', stateReason: null, comments: { totalCount: 0 },
          closedByPullRequestsReferences: empty,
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
      return new Response(JSON.stringify(issuesBySlug.get(listing[1])), { headers: { 'content-type': 'application/json' } });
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
  repositoryUrl: string; phase: string; lastIssueNumber?: number; lastItemKey?: string; failureCount?: number;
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

export function assertCallStartedInsideDeadline(label: string, runStartedAt: number, now: number): void {
  assert.ok(now - runStartedAt < HOST_JOB_DEADLINE_MS, `${label} started ${now - runStartedAt} ms into the host job, past the 5 minute deadline`);
}
