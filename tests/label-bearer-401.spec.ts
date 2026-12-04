// Label-phase failure wording when Paperclip rejects the saved board access key.
//
// The worker sends the company's board access key as a bearer on every direct label API call. When the
// host answers that bearer with a JSON 401/403 (for example an expired or revoked key), the sync error must
// say that the key was rejected and quote the host reason, instead of claiming a non-JSON browser-session
// response. Other access failures (no key sent, an HTML sign-in page, a redirect) keep the existing wording.
// Label call behavior is unchanged: the first access failure still stops the label phase for the run.
import { strict as assert } from 'node:assert';
import test from 'node:test';

import { createTestHarness } from '@paperclipai/plugin-sdk/testing';

import manifest from '../src/manifest.ts';

const API_BASE_URL = 'http://127.0.0.1:63675';
const LABELS_PATH = '/api/companies/company-1/labels';
const BOARD_KEY_VALUE = 'board-key-value-9d41c7e2';
const HOST_REJECTED_BEARER_BODY = { error: 'Agent token did not verify; obtain fresh credentials and retry' };
const HOST_NO_CREDENTIALS_BODY = { error: 'Unauthorized' };
const SIGN_IN_PAGE = '<!doctype html><html><body><h1>Sign in</h1><form><input type="password"></form></body></html>';

let importSerial = 0;
async function importFreshWorker(): Promise<typeof import('../src/worker.ts').default> {
  importSerial += 1;
  return (await import(new URL(`../src/worker.ts?label-bearer-401=${importSerial}`, import.meta.url).href)).default;
}

function refId(ref: unknown): string {
  if (typeof ref === 'string') return ref;
  const id = (ref as { secretId?: unknown } | null)?.secretId;
  return typeof id === 'string' ? id : '';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function htmlResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function getRequestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return String((input as { url?: unknown }).url);
}

function getMethod(input: unknown, init?: RequestInit): string {
  if (typeof input === 'string' || input instanceof URL) return (init?.method ?? 'GET').toUpperCase();
  return String((input as { method?: unknown }).method ?? 'GET').toUpperCase();
}

function getAuthorization(input: unknown, init?: RequestInit): string | null {
  const headers = new Headers(
    typeof input === 'string' || input instanceof URL
      ? init?.headers
      : (input as { headers?: HeadersInit }).headers ?? init?.headers
  );
  return headers.get('authorization');
}

interface LabelCall {
  method: string;
  authorization: string | null;
  status: number;
}

type LabelResponder = (call: { method: string; authorization: string | null }) => Response;

interface SyncResult {
  syncState: {
    status: string;
    createdIssuesCount?: number;
    erroredIssuesCount?: number;
    errorDetails?: { phase?: string; rawMessage?: string; suggestedAction?: string };
    recentFailures?: Array<{ phase?: string; rawMessage?: string; suggestedAction?: string; githubIssueNumber?: number }>;
  };
}

const GITHUB_ISSUES = [
  { id: 3101, number: 31, title: 'Bearer label issue 31', labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'needs triage', color: '0052cc' }] },
  { id: 3201, number: 32, title: 'Bearer label issue 32', labels: [{ name: 'area:api', color: '5319e7' }] }
];

async function runLabelSync(options: { withBoardKey: boolean; labels: LabelResponder }) {
  const plugin = await importFreshWorker();
  const harness = createTestHarness({
    manifest,
    config: {
      githubTokenRef: 'github-token-ref',
      paperclipApiBaseUrl: API_BASE_URL,
      ...(options.withBoardKey ? { paperclipBoardApiTokenRefs: { 'company-1': 'board-key-ref' } } : {})
    }
  });
  await plugin.definition.setup(harness.ctx);
  harness.ctx.http.fetch = async () => {
    throw new Error('Local Paperclip REST calls should use direct worker fetch.');
  };
  harness.ctx.secrets.resolve = async (ref) => {
    const id = refId(ref);
    if (id === 'github-token-ref') return 'github-token';
    if (id === 'board-key-ref' && options.withBoardKey) return BOARD_KEY_VALUE;
    throw new Error(`Unexpected reference: ${id}`);
  };

  await harness.performAction('settings.saveRegistration', {
    mappings: [
      {
        id: 'mapping-a',
        repositoryUrl: 'paperclipai/example-repo',
        paperclipProjectName: 'Engineering',
        paperclipProjectId: 'project-1',
        companyId: 'company-1'
      }
    ],
    syncState: { status: 'idle' },
    paperclipApiBaseUrl: API_BASE_URL
  });

  const labelCalls: LabelCall[] = [];
  const originalFetch = globalThis.fetch;
  const originalCreate = harness.ctx.issues.create;
  harness.ctx.issues.create = async (input) => originalCreate({ ...input, description: undefined });

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    const method = getMethod(input, init);
    const authorization = getAuthorization(input, init);

    if (url.pathname === LABELS_PATH) {
      const response = options.labels({ method, authorization });
      labelCalls.push({ method, authorization, status: response.status });
      return response;
    }

    if (url.pathname.startsWith('/api/')) {
      return jsonResponse({});
    }

    if (url.pathname === '/repos/paperclipai/example-repo/issues' && ['all', 'open'].includes(url.searchParams.get('state') ?? '')) {
      return jsonResponse(
        GITHUB_ISSUES.map((issue) => ({
          id: issue.id,
          number: issue.number,
          title: issue.title,
          body: 'Body',
          html_url: `https://github.com/paperclipai/example-repo/issues/${issue.number}`,
          state: 'open',
          labels: issue.labels
        }))
      );
    }

    if (url.pathname === '/graphql') {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: Record<string, unknown> };
      const query = parsed.query ?? '';
      if (query.includes('query GitHubIssueParentRelationships')) {
        return jsonResponse({
          data: {
            repository: {
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: GITHUB_ISSUES.map((issue) => ({ number: issue.number, parent: null }))
              }
            }
          }
        });
      }
      if (query.includes('query GitHubIssueStatusSnapshot')) {
        return jsonResponse({
          data: {
            repository: {
              issue: {
                number: parsed.variables?.issueNumber,
                state: 'OPEN',
                stateReason: null,
                comments: { totalCount: 0 },
                closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
              }
            }
          }
        });
      }
    }

    throw new Error(`Unexpected request: ${method} ${url.toString()}`);
  };

  try {
    const sync = (await harness.performAction('sync.runNow', { waitForCompletion: true })) as SyncResult;
    const issues = await harness.ctx.issues.list({ companyId: 'company-1' });
    return { sync, labelCalls, logs: harness.logs, issues };
  } finally {
    globalThis.fetch = originalFetch;
    harness.ctx.issues.create = originalCreate;
  }
}

function hostRejectsBearer(status: 401 | 403): LabelResponder {
  return ({ authorization }) =>
    authorization?.toLowerCase().startsWith('bearer ')
      ? jsonResponse(HOST_REJECTED_BEARER_BODY, status)
      : jsonResponse(HOST_NO_CREDENTIALS_BODY, 401);
}

function labelFailureMessages(sync: SyncResult): string[] {
  return [
    sync.syncState.errorDetails?.rawMessage ?? '',
    ...(sync.syncState.recentFailures ?? []).filter((entry) => entry.phase === 'syncing_labels').map((entry) => entry.rawMessage ?? '')
  ].filter(Boolean);
}

function assertBoardKeyNeverLeaks(result: { sync: SyncResult; logs: unknown[] }) {
  assert.ok(!JSON.stringify(result.sync).includes(BOARD_KEY_VALUE), 'the board access key must not appear in sync state');
  assert.ok(!JSON.stringify(result.logs).includes(BOARD_KEY_VALUE), 'the board access key must not appear in logs');
}

function assertIssuesImported(issues: Array<{ title: string }>) {
  for (const issue of GITHUB_ISSUES) {
    assert.ok(issues.some((entry) => entry.title === issue.title), `${issue.title} should still be imported`);
  }
}

for (const status of [401, 403] as const) {
  test(`a JSON ${status} to the saved board access key is reported as a rejected key with the host reason`, async () => {
    const result = await runLabelSync({ withBoardKey: true, labels: hostRejectsBearer(status) });
    const { sync, labelCalls, logs, issues } = result;

    // The key was sent, and the label phase still stops after the first access failure (one call per run).
    assert.equal(labelCalls.length, 1);
    assert.equal(labelCalls[0]?.authorization, `Bearer ${BOARD_KEY_VALUE}`);
    assert.equal(labelCalls[0]?.status, status);

    assert.equal(sync.syncState.status, 'error');
    assert.equal(sync.syncState.errorDetails?.phase, 'syncing_labels');
    const rawMessage = sync.syncState.errorDetails?.rawMessage ?? '';
    assert.match(rawMessage, /rejected the saved board access key/);
    assert.ok(rawMessage.includes(`HTTP ${status}`), rawMessage);
    assert.match(rawMessage, /Agent token did not verify/);
    assert.match(rawMessage, /reconnect Paperclip board access in plugin settings/);
    assert.doesNotMatch(rawMessage, /instead of JSON/);
    assert.doesNotMatch(rawMessage, /login session/);
    for (const message of labelFailureMessages(sync)) {
      assert.match(message, /rejected the saved board access key/);
      assert.doesNotMatch(message, /instead of JSON/);
    }

    const suggestedAction = sync.syncState.errorDetails?.suggestedAction ?? '';
    assert.match(suggestedAction, /reconnect Paperclip board access/);
    assert.doesNotMatch(suggestedAction, /login session/);

    // The run stop is logged once, and the list failure log flags the rejected key.
    assert.equal(logs.filter((entry) => entry.level === 'error' && /label mapping is stopped/.test(entry.message)).length, 1);
    assert.ok(
      logs.some((entry) =>
        entry.message === 'Unable to list Paperclip labels through the local API.'
        && entry.meta?.status === status
        && entry.meta?.requiresAuthentication === true
        && entry.meta?.credentialRejected === true
      )
    );

    // Per-issue import still succeeds; only the labels are counted as failed.
    assert.equal(sync.syncState.createdIssuesCount, GITHUB_ISSUES.length);
    assertIssuesImported(issues);
    assertBoardKeyNeverLeaks(result);
  });
}

test('a long host reason is shortened in the rejected-key message', async () => {
  const longReason = `Agent token did not verify; ${'x'.repeat(600)}`;
  const result = await runLabelSync({
    withBoardKey: true,
    labels: () => jsonResponse({ error: longReason }, 401)
  });
  const rawMessage = result.sync.syncState.errorDetails?.rawMessage ?? '';
  assert.match(rawMessage, /rejected the saved board access key \(HTTP 401: Agent token did not verify; x+\.\.\.\)/);
  assert.ok(!rawMessage.includes(longReason));
  assert.equal(result.labelCalls.length, 1);
});

test('a JSON 401 without a board access key keeps the existing authenticated-response message', async () => {
  const result = await runLabelSync({ withBoardKey: false, labels: hostRejectsBearer(401) });
  const { sync, labelCalls, issues } = result;

  // No key is configured, so the label call goes out without a bearer and the host answers its default 401.
  assert.equal(labelCalls.length, 1);
  assert.equal(labelCalls[0]?.authorization, null);
  assert.equal(labelCalls[0]?.status, 401);

  assert.equal(sync.syncState.status, 'error');
  assert.equal(sync.syncState.errorDetails?.phase, 'syncing_labels');
  const rawMessage = sync.syncState.errorDetails?.rawMessage ?? '';
  assert.match(rawMessage, /worker reached an authenticated Paperclip API response at http:\/\/127\.0\.0\.1:63675 instead of JSON/);
  assert.doesNotMatch(rawMessage, /rejected the saved board access key/);
  assert.match(sync.syncState.errorDetails?.suggestedAction ?? '', /could not reuse the board login session/);
  assert.ok(!result.logs.some((entry) => entry.meta?.credentialRejected === true));
  assertIssuesImported(issues);
});

test('an HTML sign-in page to the saved board access key keeps the existing authenticated-response message', async () => {
  const result = await runLabelSync({ withBoardKey: true, labels: () => htmlResponse(SIGN_IN_PAGE, 401) });
  const { sync, labelCalls, issues } = result;

  assert.equal(labelCalls.length, 1);
  assert.equal(labelCalls[0]?.authorization, `Bearer ${BOARD_KEY_VALUE}`);

  const rawMessage = sync.syncState.errorDetails?.rawMessage ?? '';
  assert.equal(sync.syncState.errorDetails?.phase, 'syncing_labels');
  assert.match(rawMessage, /worker reached an authenticated Paperclip API response at http:\/\/127\.0\.0\.1:63675 instead of JSON/);
  assert.doesNotMatch(rawMessage, /rejected the saved board access key/);
  assert.match(sync.syncState.errorDetails?.suggestedAction ?? '', /could not reuse the board login session/);
  assertIssuesImported(issues);
  assertBoardKeyNeverLeaks(result);
});

test('a redirected JSON 401 to the saved board access key keeps the existing authenticated-response message', async () => {
  const result = await runLabelSync({
    withBoardKey: true,
    labels: () => {
      const response = jsonResponse(HOST_REJECTED_BEARER_BODY, 401);
      Object.defineProperty(response, 'redirected', { value: true });
      return response;
    }
  });

  const rawMessage = result.sync.syncState.errorDetails?.rawMessage ?? '';
  assert.equal(result.labelCalls.length, 1);
  assert.match(rawMessage, /worker reached an authenticated Paperclip API response/);
  assert.doesNotMatch(rawMessage, /rejected the saved board access key/);
  assertBoardKeyNeverLeaks(result);
});

test('control: a working label API with the saved board access key maps and applies labels', async () => {
  const created: Array<{ id: string; companyId: string; name: string; color: string }> = [];
  const existing = [{ id: '00000000-0000-0000-0000-0000000000b1', companyId: 'company-1', name: 'bug', color: '#d73a4a' }];
  const result = await runLabelSync({
    withBoardKey: true,
    labels: ({ method }) => {
      if (method === 'POST') {
        const label = {
          id: `00000000-0000-0000-0000-0000000000c${created.length + 1}`,
          companyId: 'company-1',
          name: created.length === 0 ? 'needs triage' : 'area:api',
          color: '#0052cc'
        };
        created.push(label);
        return jsonResponse(label, 201);
      }
      return jsonResponse([...existing, ...created]);
    }
  });
  const { sync, labelCalls, issues } = result;

  assert.equal(sync.syncState.status, 'success');
  assert.ok(labelCalls.length > 0);
  assert.ok(labelCalls.every((call) => call.authorization === `Bearer ${BOARD_KEY_VALUE}` && call.status < 300));
  const first = issues.find((issue) => issue.title === 'Bearer label issue 31');
  const second = issues.find((issue) => issue.title === 'Bearer label issue 32');
  assert.equal((first?.labelIds ?? []).length, 2);
  assert.equal((second?.labelIds ?? []).length, 1);
  assertBoardKeyNeverLeaks(result);
});
