// Run time budget, resume checkpoint and invocation-scope handling for GitHub sync runs.
//
// The host gives a scheduled job a fixed RPC deadline (5 minutes). When it passes, the host drops the
// run's invocation scope while the worker keeps going, and every later Paperclip call fails. The sync run
// therefore stops on its own before that deadline, saves where it stopped, and resumes on the next run.

/** Deadline the host applies to one scheduled `runJob` call. The run must end well before it. */
export const HOST_JOB_RPC_TIMEOUT_MS = 5 * 60_000;

/** Time one sync run may spend working. Kept about a minute below the host job deadline. */
export const SYNC_RUN_TIME_BUDGET_MS = 4 * 60_000;

/**
 * A later company of one host job is started only while at least this much of the job's budget is left:
 * its setup, planning and first item run before any budget check, so a few seconds are not enough.
 */
export const SYNC_LATER_COMPANY_MIN_RESERVE_MS = SYNC_RUN_TIME_BUDGET_MS / 2;

/** One state key per company, so concurrent runs of different companies never share a read-modify-write. */
export function syncCheckpointScope(companyId: string | undefined) {
  return {
    scopeKind: 'instance' as const,
    stateKey: `paperclip-github-plugin-sync-checkpoint:${companyId ?? 'all'}`
  };
}

/** Phases of one traversal, in the order a run walks them. The `external-*` phases come after every repository. */
export type SyncCheckpointPhase = 'import' | 'sync' | 'pr-links' | 'external-issues' | 'external-pull-requests';

/** `repositoryUrl` of a checkpoint in the phases that run after all repositories. */
export const EXTERNAL_LINKS_CHECKPOINT_REPOSITORY = 'external-links';

/**
 * Where a budget-limited run stopped: the repository, the phase, and the last item it fully processed
 * (a GitHub issue id, or a string key for linked pull request groups and external links). `failureCount`
 * carries the failed issues of the earlier runs of the same catch-up cycle.
 */
export interface SyncCheckpoint {
  repositoryUrl: string;
  /**
   * The mapping the run stopped in. One repository can be mapped more than once (to several projects),
   * so the URL alone does not say which mapping to resume. Absent in checkpoints of older versions and
   * in the post-repository phases.
   */
  mappingId?: string;
  phase: SyncCheckpointPhase;
  lastIssueId?: number;
  lastIssueNumber?: number;
  lastItemKey?: string;
  failureCount?: number;
  savedAt: string;
}

const CHECKPOINT_PHASES: readonly SyncCheckpointPhase[] = [
  'import', 'sync', 'pr-links', 'external-issues', 'external-pull-requests'
];

export class SyncBudgetExhaustedError extends Error {
  readonly name = 'SyncBudgetExhaustedError';

  constructor(readonly budgetMs: number) {
    super(`The sync run reached its ${Math.round(budgetMs / 1000)} second time budget.`);
  }
}

export class SyncInvocationScopeLostError extends Error {
  readonly name = 'SyncInvocationScopeLostError';

  constructor(readonly rawMessage: string) {
    super(
      'The Paperclip host ended this sync run\'s invocation scope (the host job deadline passed). '
      + 'The run was stopped at once; it resumes from its checkpoint on the next run.'
    );
  }
}

const INVOCATION_SCOPE_ERROR_PATTERN = /missing, expired, or unknown invocation scope/i;

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' ? error : '';
}

/** Upper bound on the errors one classification visits, so a huge or hostile error graph stays cheap. */
const MAX_ERROR_GRAPH_NODES = 256;

/**
 * Finds the first error in `error`'s graph that matches: the error itself, its `cause` chain, and the
 * members of any `errors` array (an `AggregateError`, for example one that wraps a failed Paperclip call
 * together with a failed ledger write). Breadth-first, each node visited once, so cycles terminate.
 */
export function findInErrorGraph(error: unknown, matches: (candidate: unknown) => boolean): unknown {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0 && seen.size < MAX_ERROR_GRAPH_NODES) {
    const current = pending.shift();
    if (current === undefined || current === null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (matches(current)) {
      return current;
    }
    if (typeof current !== 'object') {
      continue;
    }
    const { cause, errors } = current as { cause?: unknown; errors?: unknown };
    if (cause !== undefined) {
      pending.push(cause);
    }
    if (Array.isArray(errors)) {
      pending.push(...errors);
    }
  }
  return undefined;
}

function isRawInvocationScopeError(candidate: unknown): boolean {
  return candidate instanceof SyncInvocationScopeLostError
    || INVOCATION_SCOPE_ERROR_PATTERN.test(errorMessageOf(candidate));
}

export function isInvocationScopeError(error: unknown): boolean {
  if (error instanceof SyncInvocationScopeLostError) {
    return true;
  }
  return findInErrorGraph(error, isRawInvocationScopeError) !== undefined;
}

export function toInvocationScopeLostError(error: unknown): SyncInvocationScopeLostError {
  if (error instanceof SyncInvocationScopeLostError) {
    return error;
  }
  const found = findInErrorGraph(error, isRawInvocationScopeError);
  if (found instanceof SyncInvocationScopeLostError) {
    return found;
  }
  return new SyncInvocationScopeLostError(errorMessageOf(found ?? error));
}

/** The budget stop inside `error`, also when it is nested in a `cause` or an `AggregateError`. */
export function findSyncBudgetExhaustedError(error: unknown): SyncBudgetExhaustedError | undefined {
  return findInErrorGraph(error, (candidate) => candidate instanceof SyncBudgetExhaustedError) as
    SyncBudgetExhaustedError | undefined;
}

/** A run stops on any of these; they are never recorded as one failed issue and skipped past. */
export function isRunStoppingBudgetOrScopeError(error: unknown): boolean {
  return isInvocationScopeError(error) || findSyncBudgetExhaustedError(error) !== undefined;
}

/**
 * The time one host job may use. Start it once when the job begins and share it: every run of the job
 * takes its own `forRun()` view, which shares the clock but guards its own forward progress.
 */
export class SyncRunBudget {
  private progressed = false;

  constructor(
    readonly budgetMs: number = SYNC_RUN_TIME_BUDGET_MS,
    private readonly startedAt: number = Date.now()
  ) {}

  forRun(): SyncRunBudget {
    return new SyncRunBudget(this.budgetMs, this.startedAt);
  }

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  remainingMs(): number {
    return this.budgetMs - this.elapsedMs();
  }

  isExhausted(): boolean {
    return this.elapsedMs() >= this.budgetMs;
  }

  /** A run calls this when an item or phase is finished, so the next budget stop cannot be a no-op run. */
  noteProgress(): void {
    this.progressed = true;
  }

  /** Throws once the time is gone, but never before this run finished its first item. */
  throwIfExhausted(): void {
    if (this.progressed && this.isExhausted()) {
      throw new SyncBudgetExhaustedError(this.budgetMs);
    }
  }
}

export function normalizeSyncCheckpoints(value: unknown): Record<string, SyncCheckpoint> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const result: Record<string, SyncCheckpoint> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const phase = CHECKPOINT_PHASES.find((candidate) => candidate === record.phase);
    if (typeof record.repositoryUrl !== 'string' || !record.repositoryUrl || !phase) {
      continue;
    }
    result[key] = {
      repositoryUrl: record.repositoryUrl,
      ...(typeof record.mappingId === 'string' && record.mappingId ? { mappingId: record.mappingId } : {}),
      phase,
      ...(typeof record.lastIssueId === 'number' ? { lastIssueId: record.lastIssueId } : {}),
      ...(typeof record.lastIssueNumber === 'number' ? { lastIssueNumber: record.lastIssueNumber } : {}),
      ...(typeof record.lastItemKey === 'string' ? { lastItemKey: record.lastItemKey } : {}),
      ...(typeof record.failureCount === 'number' && record.failureCount > 0
        ? { failureCount: record.failureCount }
        : {}),
      savedAt: typeof record.savedAt === 'string' ? record.savedAt : new Date(0).toISOString()
    };
  }
  return result;
}

/** Reads the one checkpoint stored under a company's own state key. */
export function normalizeSyncCheckpoint(value: unknown): SyncCheckpoint | undefined {
  return normalizeSyncCheckpoints({ checkpoint: value }).checkpoint;
}

export type ResumePosition =
  | { kind: 'none' }
  /**
   * `resumeItems`: the checkpoint's phase and last item belong to this mapping, so the run continues after
   * that item. When false the run starts this mapping at its first item.
   */
  | { kind: 'repository'; index: number; resumeItems: boolean }
  | { kind: 'external' };

/**
 * Where a run starts: the mapping the checkpoint names, the post-repository phases, or the beginning.
 * `repositoryUrls[i]` and `mappingIds[i]` describe mapping `i`; one repository can be mapped more than once.
 *
 * - A checkpoint that names its mapping, and that mapping still has the checkpoint's repository, resumes that
 *   mapping after its last item, also when the same repository is mapped earlier in the list.
 * - A checkpoint without a mapping (written by an older version) resumes after its last item only when exactly
 *   one mapping has its repository.
 * - Otherwise (the named mapping is gone or changed, or an older checkpoint whose repository is mapped twice)
 *   the run starts at the first mapping of the repository, at its first item: it may redo work, which is
 *   safe, and never applies one mapping's position to another, which could skip work.
 */
export function resolveResumePosition(
  checkpoint: SyncCheckpoint | undefined,
  repositoryUrls: readonly (string | undefined)[],
  mappingIds: readonly (string | undefined)[] = []
): ResumePosition {
  if (!checkpoint) {
    return { kind: 'none' };
  }
  if (checkpoint.phase === 'external-issues' || checkpoint.phase === 'external-pull-requests') {
    return { kind: 'external' };
  }
  if (checkpoint.mappingId) {
    const exact = repositoryUrls.findIndex(
      (url, index) => url === checkpoint.repositoryUrl && mappingIds[index] === checkpoint.mappingId
    );
    if (exact >= 0) {
      return { kind: 'repository', index: exact, resumeItems: true };
    }
  }
  const index = repositoryUrls.findIndex((url) => url === checkpoint.repositoryUrl);
  if (index < 0) {
    return { kind: 'none' };
  }
  const mappedOnce = repositoryUrls.filter((url) => url === checkpoint.repositoryUrl).length === 1;
  return { kind: 'repository', index, resumeItems: !checkpoint.mappingId && mappedOnce };
}

/** Runs `run` for each group after the checkpointed group, checking the stop condition before every group. */
export async function runGroupsAfterCheckpoint<T>(params: {
  groups: ReadonlyArray<readonly [string, T[]]>;
  afterKey: string | undefined;
  assertNotStopped: () => Promise<void>;
  run: (key: string, items: T[]) => Promise<void>;
  onGroupDone: (key: string) => void;
}): Promise<void> {
  for (const [key, items] of itemsAfterCheckpoint(params.groups, params.afterKey, (group) => group[0])) {
    await params.assertNotStopped();
    await params.run(key, items);
    params.onGroupDone(key);
  }
}

/**
 * Items still to process after a checkpoint. When the last processed item is not in the list any more
 * (closed, removed), the whole list is returned: processing is idempotent, so redoing work is safe and
 * skipping unprocessed work is not.
 */
export function itemsAfterCheckpoint<T>(
  items: readonly T[],
  lastProcessedId: number | string | undefined,
  getId: (item: T) => number | string
): T[] {
  if (lastProcessedId === undefined) {
    return [...items];
  }
  const index = items.findIndex((item) => getId(item) === lastProcessedId);
  return index < 0 ? [...items] : items.slice(index + 1);
}

export function buildPartialSyncMessage(params: {
  repositoryUrl: string;
  phase: SyncCheckpointPhase;
  completedIssueCount: number;
  totalIssueCount: number;
  budgetMs: number;
  failedIssueCount?: number;
}): string {
  const { repositoryUrl, phase, completedIssueCount, totalIssueCount, budgetMs, failedIssueCount = 0 } = params;
  const seconds = Math.round(budgetMs / 1000);
  const where = phase === 'import' ? 'importing' : 'syncing';
  const failures = failedIssueCount > 0
    ? ` ${failedIssueCount} issue${failedIssueCount === 1 ? '' : 's'} failed so far in this catch-up cycle; see the failure log.`
    : '';
  return `Sync paused after its ${seconds} second time budget (${where} ${repositoryUrl}, `
    + `${completedIssueCount} of ${totalIssueCount} issues done this run). It continues from there on the next scheduled run.${failures}`;
}

/** Message for the run that finishes a catch-up cycle after earlier runs of it had failed issues. */
export function buildCarriedFailureMessage(carriedFailureCount: number): string {
  return `The catch-up sync finished, but ${carriedFailureCount} issue${carriedFailureCount === 1 ? '' : 's'} `
    + 'failed in earlier runs of the same cycle. Run a sync again to retry them.';
}

/** A run that stopped at its time budget still needs attention when issues failed in this catch-up cycle. */
export function syncNeedsAttention(syncState: { status: string; erroredIssuesCount?: number }): boolean {
  return syncState.status === 'error'
    || (syncState.status === 'partial' && (syncState.erroredIssuesCount ?? 0) > 0);
}
