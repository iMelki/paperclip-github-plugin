// Run time budget, resume checkpoint and invocation-scope handling for GitHub sync runs.
//
// The host gives a scheduled job a fixed RPC deadline (5 minutes). When it passes, the host drops the
// run's invocation scope while the worker keeps going, and every later Paperclip call fails. The sync run
// therefore stops on its own before that deadline, saves where it stopped, and resumes on the next run.

/** Deadline the host applies to one scheduled `runJob` call. The run must end well before it. */
export const HOST_JOB_RPC_TIMEOUT_MS = 5 * 60_000;

/** Time one sync run may spend working. Kept about a minute below the host job deadline. */
export const SYNC_RUN_TIME_BUDGET_MS = 4 * 60_000;

export const SYNC_CHECKPOINT_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-sync-checkpoint'
};

export type SyncCheckpointPhase = 'import' | 'sync';

/** Where a budget-limited run stopped: the repository and the last issue it fully processed. */
export interface SyncCheckpoint {
  repositoryUrl: string;
  phase: SyncCheckpointPhase;
  lastIssueId?: number;
  lastIssueNumber?: number;
  savedAt: string;
}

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

export function isInvocationScopeError(error: unknown): boolean {
  if (error instanceof SyncInvocationScopeLostError) {
    return true;
  }
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (INVOCATION_SCOPE_ERROR_PATTERN.test(errorMessageOf(current))) {
      return true;
    }
    current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export function toInvocationScopeLostError(error: unknown): SyncInvocationScopeLostError {
  return error instanceof SyncInvocationScopeLostError
    ? error
    : new SyncInvocationScopeLostError(errorMessageOf(error));
}

/** A run stops on any of these; they are never recorded as one failed issue and skipped past. */
export function isRunStoppingBudgetOrScopeError(error: unknown): boolean {
  return error instanceof SyncBudgetExhaustedError || isInvocationScopeError(error);
}

export class SyncRunBudget {
  private readonly startedAt: number;

  constructor(readonly budgetMs: number = SYNC_RUN_TIME_BUDGET_MS) {
    this.startedAt = Date.now();
  }

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  isExhausted(): boolean {
    return this.elapsedMs() >= this.budgetMs;
  }

  throwIfExhausted(): void {
    if (this.isExhausted()) {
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
    const phase = record.phase === 'sync' ? 'sync' : record.phase === 'import' ? 'import' : null;
    if (typeof record.repositoryUrl !== 'string' || !record.repositoryUrl || !phase) {
      continue;
    }
    result[key] = {
      repositoryUrl: record.repositoryUrl,
      phase,
      ...(typeof record.lastIssueId === 'number' ? { lastIssueId: record.lastIssueId } : {}),
      ...(typeof record.lastIssueNumber === 'number' ? { lastIssueNumber: record.lastIssueNumber } : {}),
      savedAt: typeof record.savedAt === 'string' ? record.savedAt : new Date(0).toISOString()
    };
  }
  return result;
}

export function checkpointKey(companyId: string | undefined): string {
  return companyId ?? '';
}

/**
 * Items still to process after a checkpoint. When the last processed item is not in the list any more
 * (closed, removed), the whole list is returned: processing is idempotent, so redoing work is safe and
 * skipping unprocessed work is not.
 */
export function itemsAfterCheckpoint<T>(
  items: readonly T[],
  lastProcessedId: number | undefined,
  getId: (item: T) => number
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
}): string {
  const { repositoryUrl, phase, completedIssueCount, totalIssueCount, budgetMs } = params;
  const seconds = Math.round(budgetMs / 1000);
  return `Sync paused after its ${seconds} second time budget (${phase === 'import' ? 'importing' : 'syncing'} ${repositoryUrl}, `
    + `${completedIssueCount} of ${totalIssueCount} issues done this run). It continues from there on the next scheduled run.`;
}
