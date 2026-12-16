// GitHub App authentication through the real worker: sync uses a minted installation token, mint
// failures stop every GitHub call, identity falls back to the App bot, assign_to_current_user refuses,
// and a company without an App binding keeps the saved-token path unchanged.
import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { createTestHarness } from '@paperclipai/plugin-sdk/testing';

import { clearGitHubAppAuthCaches } from '../src/github-app-auth.ts';
import manifest from '../src/manifest.ts';

const COMPANY_ID = 'company-1';
const PAT_VALUE = 'ghp_personalAccessTokenValue';
const PAT_SECRET_ID = 'secret-pat';
const KEY_SECRET_ID = 'secret-app-key';
const CANDIDATE_KEY_SECRET_ID = 'secret-app-key-candidate';
const INSTALLATION_TOKEN = 'ghs_installationTokenValue0123456789';
const APP_ID = 424242;
const INSTALLATION_ID = 777;
const SLUG = 'example-sync-app';
const { privateKey: PRIVATE_KEY_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const PRIVATE_KEY_BODY = PRIVATE_KEY_PEM.split('\n')[1] ?? '';

let importSerial = 0;
async function importFreshWorker(): Promise<typeof import('../src/worker.ts').default> {
  importSerial += 1;
  return (await import(new URL(`../src/worker.ts?github-app-worker=${importSerial}`, import.meta.url).href)).default;
}

function refId(ref: unknown): string {
  if (typeof ref === 'string') return ref;
  const id = (ref as { secretId?: unknown } | null)?.secretId;
  return typeof id === 'string' ? id : '';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function requestUrl(input: unknown): URL {
  if (typeof input === 'string') return new URL(input);
  if (input instanceof URL) return input;
  return new URL(String((input as { url?: unknown }).url));
}

function requestMethod(input: unknown, init?: RequestInit): string {
  if (typeof input === 'string' || input instanceof URL) return (init?.method ?? 'GET').toUpperCase();
  return String((input as { method?: unknown }).method ?? init?.method ?? 'GET').toUpperCase();
}

function requestAuthorization(input: unknown, init?: RequestInit): string | null {
  const headers = new Headers(
    typeof input === 'string' || input instanceof URL
      ? init?.headers
      : (input as { headers?: HeadersInit }).headers ?? init?.headers
  );
  return headers.get('authorization');
}

interface GitHubCall {
  method: string;
  path: string;
  authorization: string | null;
}

interface AppHarnessOptions {
  withApp?: boolean;
  partialApp?: boolean;
  withPat?: boolean;
  mintStatus?: number;
  config?: Record<string, unknown>;
}

async function createHarness(options: AppHarnessOptions = {}) {
  clearGitHubAppAuthCaches();
  const plugin = await importFreshWorker();
  const withApp = options.withApp ?? true;
  const withPat = options.withPat ?? true;
  const harness = createTestHarness({
    manifest,
    config: options.config ?? {
      ...(withPat ? { githubTokenRefs: { [COMPANY_ID]: { type: 'secret_ref', secretId: PAT_SECRET_ID } } } : {}),
      ...(withApp
        ? {
            ...(options.partialApp ? {} : { githubAppBindings: { [COMPANY_ID]: { appId: APP_ID, installationId: INSTALLATION_ID } } }),
            githubAppPrivateKeyRefs: { [COMPANY_ID]: { type: 'secret_ref', secretId: KEY_SECRET_ID } }
          }
        : {})
    }
  });
  const secretReads: string[] = [];
  harness.ctx.secrets.resolve = async (ref) => {
    const id = refId(ref);
    secretReads.push(id);
    if (id === PAT_SECRET_ID) return PAT_VALUE;
    if (id === KEY_SECRET_ID || id === CANDIDATE_KEY_SECRET_ID) return PRIVATE_KEY_PEM;
    throw new Error(`Unexpected secret reference: ${id}`);
  };
  await plugin.definition.setup(harness.ctx);
  return { harness, secretReads, plugin };
}

async function withGitHubFetch<T>(
  options: { mintStatus?: number; extra?: (call: GitHubCall, url: URL, init?: RequestInit) => Response | undefined },
  run: (calls: GitHubCall[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: GitHubCall[] = [];
  globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);
    const call: GitHubCall = {
      method: requestMethod(input, init),
      path: `${url.host}${url.pathname}`,
      authorization: requestAuthorization(input, init)
    };
    calls.push(call);
    if (url.pathname.startsWith('/api/')) {
      return jsonResponse({});
    }
    if (url.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`) {
      return options.mintStatus && options.mintStatus >= 400
        ? jsonResponse({ message: `Bad credentials ${INSTALLATION_TOKEN}` }, options.mintStatus)
        : jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/app') {
      return jsonResponse({ slug: SLUG, id: APP_ID });
    }
    const extra = options.extra?.(call, url, init);
    if (extra) return extra;
    if (url.pathname === '/repos/paperclipai/example-repo/issues') {
      return jsonResponse([]);
    }
    if (url.pathname === '/graphql') {
      return jsonResponse({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
    }
    throw new Error(`Unexpected request: ${call.method} ${url.toString()}`);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function saveMapping(harness: Awaited<ReturnType<typeof createHarness>>['harness']) {
  await harness.performAction('settings.saveRegistration', {
    companyId: COMPANY_ID,
    mappings: [
      {
        id: 'mapping-a',
        repositoryUrl: 'paperclipai/example-repo',
        paperclipProjectName: 'Engineering',
        paperclipProjectId: 'project-1',
        companyId: COMPANY_ID
      }
    ],
    syncState: { status: 'idle' }
  });
}

function assertNoSecrets(label: string, value: unknown) {
  const rendered = JSON.stringify(value);
  for (const secret of [INSTALLATION_TOKEN, PRIVATE_KEY_PEM, PRIVATE_KEY_BODY, PAT_VALUE]) {
    assert.ok(!rendered.includes(secret.replace(/\n/g, '\\n')) && !rendered.includes(secret), `${label} must not contain a credential`);
  }
}

test('sync authenticates GitHub calls with a minted installation token, not the saved token', async () => {
  const { harness, secretReads } = await createHarness();
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
      syncState: { status: string };
    };

    assert.notEqual(result.syncState.status, 'error', JSON.stringify(result.syncState));
    const mints = calls.filter((call) => call.path === `api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`);
    assert.equal(mints.length, 1, 'exactly one installation token was minted');
    assert.equal(mints[0]?.method, 'POST');

    const githubCalls = calls.filter((call) => call.path.startsWith('api.github.com/repos/'));
    assert.ok(githubCalls.length > 0, 'the sync made GitHub API calls');
    for (const call of githubCalls) {
      assert.ok(call.authorization?.includes(INSTALLATION_TOKEN), `${call.path} used the installation token`);
      assert.ok(!call.authorization?.includes(PAT_VALUE), `${call.path} did not use the saved token`);
    }
    assert.ok(!secretReads.includes(PAT_SECRET_ID), 'the saved token secret was never resolved while the App is bound');
    assert.ok(secretReads.includes(KEY_SECRET_ID));
  });

  assertNoSecrets('logs', harness.logs);
  assertNoSecrets('sync state', await harness.getData('settings.registration', { companyId: COMPANY_ID }));
});

test('a mint failure stops the sync before any GitHub API call and leaks nothing', async () => {
  const { harness } = await createHarness();
  await saveMapping(harness);

  await withGitHubFetch({ mintStatus: 401 }, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
      syncState: { status: string; errorDetails?: { rawMessage?: string } };
    };

    assert.equal(result.syncState.status, 'error');
    assert.match(JSON.stringify(result.syncState), /installation token request failed/i);
    assert.deepEqual(
      calls.filter((call) => call.path.startsWith('api.github.com/repos/')),
      [],
      'no repository call may be made without a token'
    );
    assert.ok(!calls.some((call) => call.authorization?.includes(PAT_VALUE)), 'it must not fall back to the saved token');
    assertNoSecrets('sync result', result);
  });
  assertNoSecrets('logs', harness.logs);
});

test('half-saved App config fails closed instead of falling back to the saved token', async () => {
  const { harness } = await createHarness({ partialApp: true });
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
      syncState: { status: string };
    };
    assert.equal(result.syncState.status, 'error');
    assert.match(JSON.stringify(result.syncState), /only partly configured/);
    assert.deepEqual(calls.filter((call) => call.path.startsWith('api.github.com/')), []);
  });
});

test('a company without an App binding keeps the saved-token path unchanged', async () => {
  const { harness, secretReads } = await createHarness({ withApp: false });
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
      syncState: { status: string };
    };
    assert.notEqual(result.syncState.status, 'error', JSON.stringify(result.syncState));

    assert.ok(!calls.some((call) => call.path.includes('/app')), 'no App endpoint is called');
    const githubCalls = calls.filter((call) => call.path.startsWith('api.github.com/repos/'));
    assert.ok(githubCalls.length > 0);
    for (const call of githubCalls) {
      assert.ok(call.authorization?.includes(PAT_VALUE), `${call.path} used the saved token`);
    }
    assert.ok(!secretReads.includes(KEY_SECRET_ID));
  });
});

test('settings.validateGitHubApp reports the App bot identity from GET /app', async () => {
  const { harness } = await createHarness({ withApp: false });

  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('settings.validateGitHubApp', {
      companyId: COMPANY_ID,
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      githubAppPrivateKeyCandidateRef: CANDIDATE_KEY_SECRET_ID
    })) as { login: string };

    assert.equal(result.login, `${SLUG}[bot]`);
    assert.ok(calls.some((call) => call.path === 'api.github.com/app'));
    assert.ok(!calls.some((call) => call.path === 'api.github.com/user'), 'an installation identity never calls GET /user');
    assertNoSecrets('validate result', result);
  });
});

test('settings.validateGitHubApp refuses an incomplete request and a rejected key', async () => {
  const { harness } = await createHarness({ withApp: false });

  await assert.rejects(
    harness.performAction('settings.validateGitHubApp', { companyId: COMPANY_ID, appId: APP_ID }),
    /required to validate the GitHub App/
  );

  await withGitHubFetch({ mintStatus: 401 }, async () => {
    await assert.rejects(
      harness.performAction('settings.validateGitHubApp', {
        companyId: COMPANY_ID,
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        githubAppPrivateKeyCandidateRef: CANDIDATE_KEY_SECRET_ID
      }),
      (error: unknown) => {
        assert.match(String(error), /github_app_error:mint_http_401/);
        assert.ok(!String(error).includes('Bad credentials'), 'no upstream text in the action error');
        assertNoSecrets('validation error', String(error));
        return true;
      }
    );
  });
});

test('assign_to_current_user refuses while App auth is active and makes no GitHub call', async () => {
  const { harness } = await createHarness();
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    const result = await harness.executeTool(
      'assign_to_current_user',
      { repository: 'paperclipai/example-repo', issueNumber: 12 },
      { agentId: 'agent-1', runId: 'run-1', companyId: COMPANY_ID, projectId: 'project-1' }
    );

    assert.match(result.error ?? '', /not available while GitHub App authentication is active/);
    assert.deepEqual(calls.filter((call) => call.path.startsWith('api.github.com/')), []);
  });
});

test('assign_to_current_user still resolves the token owner when no App is bound', async () => {
  const { harness } = await createHarness({ withApp: false });
  await saveMapping(harness);

  await withGitHubFetch(
    {
      extra: (call, url) => {
        if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && call.method === 'GET') {
          return jsonResponse({ id: 1200, number: 12, title: 'Issue', state: 'open', html_url: 'https://github.com/paperclipai/example-repo/issues/12', assignees: [], labels: [] });
        }
        if (url.pathname === '/user') {
          return jsonResponse({ login: 'token-owner' });
        }
        if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && call.method === 'PATCH') {
          return jsonResponse({ id: 1200, number: 12, title: 'Issue', state: 'open', html_url: 'https://github.com/paperclipai/example-repo/issues/12', assignees: [{ login: 'token-owner' }], labels: [] });
        }
        return undefined;
      }
    },
    async (calls) => {
      const result = await harness.executeTool(
        'assign_to_current_user',
        { repository: 'paperclipai/example-repo', issueNumber: 12 },
        { agentId: 'agent-1', runId: 'run-1', companyId: COMPANY_ID, projectId: 'project-1' }
      );
      assert.ok(!result.error, result.error);
      assert.ok(calls.some((call) => call.path === 'api.github.com/user'));
    }
  );
});

const PAT_REF = { type: 'secret_ref', secretId: PAT_SECRET_ID };
const KEY_REF = { type: 'secret_ref', secretId: KEY_SECRET_ID };
const BINDING = { appId: APP_ID, installationId: INSTALLATION_ID };
const mintCount = (calls: GitHubCall[]) =>
  calls.filter((call) => call.path === `api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`).length;
const repoCalls = (calls: GitHubCall[]) => calls.filter((call) => call.path.startsWith('api.github.com/repos/'));

for (const [label, appConfig] of [
  ['installation id 0 and no key ref', { githubAppBindings: { [COMPANY_ID]: { appId: 123, installationId: 0 } } }],
  ['valid ids and an empty key ref', { githubAppBindings: { [COMPANY_ID]: BINDING }, githubAppPrivateKeyRefs: { [COMPANY_ID]: { type: 'secret_ref', secretId: '' } } }],
  ['valid ids and a pasted PEM as the key ref', { githubAppBindings: { [COMPANY_ID]: BINDING }, githubAppPrivateKeyRefs: { [COMPANY_ID]: PRIVATE_KEY_PEM } }],
  ['a key ref and unusable ids', { githubAppBindings: { [COMPANY_ID]: { appId: 'abc', installationId: 1 } }, githubAppPrivateKeyRefs: { [COMPANY_ID]: KEY_REF } }]
] as const) {
  test(`malformed stored App config (${label}) is refused and never falls back to the saved token`, async () => {
    const { harness, secretReads } = await createHarness({
      config: { githubTokenRefs: { [COMPANY_ID]: PAT_REF }, ...appConfig }
    });
    await saveMapping(harness);

    await withGitHubFetch({}, async (calls) => {
      const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
        syncState: { status: string };
      };
      assert.equal(result.syncState.status, 'error');
      assert.match(JSON.stringify(result.syncState), /only partly configured or invalid/);
      assert.deepEqual(calls.filter((call) => call.path.startsWith('api.github.com/')), []);
      assert.ok(!secretReads.includes(PAT_SECRET_ID), 'the saved token was not even resolved');
    });
  });
}

test('validating a candidate does not warm the active binding cache', async () => {
  const { harness } = await createHarness();
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    await harness.performAction('settings.validateGitHubApp', {
      companyId: COMPANY_ID,
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      // The same secret id as the active key, so a shared cache entry would be visible to the active run.
      githubAppPrivateKeyCandidateRef: KEY_SECRET_ID
    });
    assert.equal(mintCount(calls), 1);
    await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID });
    assert.equal(mintCount(calls), 2, 'the active run minted its own token instead of reusing the candidate check');
  });
});

test('a warm cache still needs the active key secret: when it stops resolving, no cached token is used', async () => {
  const { harness } = await createHarness();
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID });
    assert.equal(mintCount(calls), 1);
    const repoCallsBefore = repoCalls(calls).length;
    assert.ok(repoCallsBefore > 0);

    harness.ctx.secrets.resolve = async () => {
      throw new Error('binding removed');
    };
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
      syncState: { status: string };
    };
    assert.equal(result.syncState.status, 'error');
    assert.equal(repoCalls(calls).length, repoCallsBefore, 'no GitHub call was made with the cached token');
  });
});

test('a config change clears the cached installation token', async () => {
  const { harness, plugin } = await createHarness();
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID });
    await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID });
    assert.equal(mintCount(calls), 1, 'second run reused the cached token');
    await plugin.definition.onConfigChanged?.({}, { companyId: COMPANY_ID } as never);
    await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID });
    assert.equal(mintCount(calls), 2, 'the run after a config change minted a fresh token');
  });
});

for (const status of [401, 500] as const) {
  test(`a ${status} on a repository call after minting logs structured diagnostics and leaks no credential`, async () => {
    const { harness } = await createHarness();
    await saveMapping(harness);
    const leak = `upstream echoed ${INSTALLATION_TOKEN} and ghs_zzzzzzzzzzzzzzzzzzzzzzzz9999 ${PRIVATE_KEY_PEM}`;

    await withGitHubFetch(
      {
        extra: (_call, url) =>
          url.pathname === '/repos/paperclipai/example-repo/issues' ? jsonResponse({ message: leak }, status) : undefined
      },
      async (calls) => {
        const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as {
          syncState: { status: string };
        };
        assert.equal(result.syncState.status, 'error');
        assert.ok(repoCalls(calls).length > 0, 'the failing call really ran with the minted token');
        assertNoSecrets('sync result', result);
        assert.ok(!JSON.stringify(result).includes('ghs_zzzz'));
      }
    );
    const failureLogs = harness.logs.filter((entry) => entry.message === 'GitHub API request failed.');
    assert.ok(failureLogs.length > 0);
    for (const entry of failureLogs) {
      assert.equal(entry.meta?.status, status);
      assert.equal(entry.meta?.authKind, 'github_app');
      assert.ok(!('error' in (entry.meta ?? {})) && !('responseMessage' in (entry.meta ?? {})), 'no upstream free text is logged');
    }
    assertNoSecrets('logs', harness.logs);
    assert.ok(!JSON.stringify(harness.logs).includes('ghs_zzzz'));
  });
}

test('an unscoped run never uses one company\'s App for another company\'s mappings', async () => {
  const { harness, secretReads } = await createHarness({
    config: {
      githubTokenRefs: { [COMPANY_ID]: PAT_REF, 'company-2': PAT_REF },
      githubAppBindings: { [COMPANY_ID]: BINDING },
      githubAppPrivateKeyRefs: { [COMPANY_ID]: KEY_REF }
    }
  });
  await saveMapping(harness);
  await harness.performAction('settings.saveRegistration', {
    companyId: 'company-2',
    mappings: [
      { id: 'mapping-b', repositoryUrl: 'paperclipai/other-repo', paperclipProjectName: 'Other', paperclipProjectId: 'project-2', companyId: 'company-2' }
    ],
    syncState: { status: 'idle' }
  });

  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true })) as { syncState: { status: string } };
    assert.equal(result.syncState.status, 'error');
    assert.match(JSON.stringify(result.syncState), /no company scope/);
    assert.equal(mintCount(calls), 0, 'no App token was minted for an unscoped run');
    assert.deepEqual(calls.filter((call) => call.path.startsWith('api.github.com/')), []);
    assert.ok(!secretReads.includes(PAT_SECRET_ID), 'no saved token was used for it either');
  });

  await withGitHubFetch({}, async (calls) => {
    const scoped = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as { syncState: { status: string } };
    assert.notEqual(scoped.syncState.status, 'error', JSON.stringify(scoped.syncState));
    assert.equal(mintCount(calls), 1, 'the company-scoped run still uses its own App');
  });
});

for (const [label, appConfig] of [
  ['a string instead of a map', { githubAppBindings: 'corrupted' }],
  ['an array instead of a map', { githubAppPrivateKeyRefs: [] }],
  ['null instead of a map', { githubAppBindings: null }],
  ['a number instead of a map', { githubAppPrivateKeyRefs: 7 }],
  ['a stored null entry for the company', { githubAppBindings: { [COMPANY_ID]: null } }],
  ['a stored null key ref entry for the company', { githubAppPrivateKeyRefs: { [COMPANY_ID]: null } }]
] as const) {
  test(`corrupted stored App config (${label}) fails closed instead of selecting the saved token`, async () => {
    const { harness, secretReads } = await createHarness({
      config: { githubTokenRefs: { [COMPANY_ID]: PAT_REF }, ...appConfig }
    });
    await saveMapping(harness);
    await withGitHubFetch({}, async (calls) => {
      const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as { syncState: { status: string } };
      assert.equal(result.syncState.status, 'error');
      assert.match(JSON.stringify(result.syncState), /only partly configured or invalid/);
      assert.deepEqual(calls.filter((call) => call.path.startsWith('api.github.com/')), []);
      assert.ok(!secretReads.includes(PAT_SECRET_ID));
    });
  });
}

test('a config with the App keys simply absent (a deliberate removal) uses the saved token', async () => {
  const { harness } = await createHarness({ config: { githubTokenRefs: { [COMPANY_ID]: PAT_REF } } });
  await saveMapping(harness);
  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as { syncState: { status: string } };
    assert.notEqual(result.syncState.status, 'error', JSON.stringify(result.syncState));
    assert.equal(mintCount(calls), 0);
  });
});

test('credential-like text injected into every upstream error field never reaches the thrown error, logs, state or tools', async () => {
  const { harness } = await createHarness();
  await saveMapping(harness);
  const bait = `${INSTALLATION_TOKEN}-bait-${PRIVATE_KEY_BODY}`;
  const upstreamHeaders = {
    'x-github-request-id': INSTALLATION_TOKEN,
    'x-accepted-github-permissions': `issues=write; ${INSTALLATION_TOKEN}`,
    'retry-after': INSTALLATION_TOKEN,
    'x-custom-echo': bait
  };

  await withGitHubFetch(
    {
      extra: (_call, url) =>
        url.pathname === '/repos/paperclipai/example-repo/issues'
          ? new Response(
              JSON.stringify({
                message: `${bait} rate limit`,
                documentation_url: `https://example.invalid/${bait}`,
                errors: [{ resource: INSTALLATION_TOKEN, field: bait, code: INSTALLATION_TOKEN, message: bait }, { resource: 'free text bait', field: 'free text bait', code: 'free text bait', message: 'free text bait' }]
              }),
              { status: 500, headers: { 'content-type': 'application/json', ...upstreamHeaders } }
            )
          : undefined
    },
    async () => {
      const result = (await harness.performAction('sync.runNow', { waitForCompletion: true, companyId: COMPANY_ID })) as { syncState: { status: string } };
      assert.equal(result.syncState.status, 'error');
      assertNoSecrets('sync result', result);
      assert.ok(!JSON.stringify(result).includes('bait'));
    }
  );
  assertNoSecrets('logs', harness.logs);
  assert.ok(!JSON.stringify(harness.logs).includes('bait'));
});

test('an unscoped call fails closed when several companies have App config, never using a saved token', async () => {
  const { harness, secretReads } = await createHarness({
    config: {
      githubTokenRefs: { [COMPANY_ID]: PAT_REF },
      githubAppBindings: { [COMPANY_ID]: BINDING, 'company-2': BINDING },
      githubAppPrivateKeyRefs: { [COMPANY_ID]: KEY_REF, 'company-2': KEY_REF }
    }
  });
  await saveMapping(harness);

  await withGitHubFetch({}, async (calls) => {
    const result = (await harness.performAction('sync.runNow', { waitForCompletion: true })) as { syncState: { status: string } };
    assert.equal(result.syncState.status, 'error');
    assert.match(JSON.stringify(result.syncState), /no company scope/);
    assert.deepEqual(calls.filter((call) => call.path.startsWith('api.github.com/')), []);
    assert.ok(!secretReads.includes(PAT_SECRET_ID));
  });
});

test('an App-only setup counts as a configured credential for unscoped settings reads', async () => {
  const { harness } = await createHarness({ withPat: false });
  const unscoped = (await harness.getData('settings.registration', {})) as { githubTokenConfigured?: boolean };
  assert.equal(unscoped.githubTokenConfigured, true);
  const scoped = (await harness.getData('settings.registration', { companyId: COMPANY_ID })) as {
    githubTokenConfigured?: boolean;
    githubAppConfigured?: boolean;
  };
  assert.equal(scoped.githubAppConfigured, true);
});

test('a raw PEM in a secret ref field is rejected before any secret is resolved', async () => {
  const { harness, secretReads } = await createHarness({ withApp: false });
  secretReads.length = 0;
  for (const field of ['githubAppPrivateKeyRef', 'githubAppPrivateKeyCandidateRef']) {
    await assert.rejects(
      harness.performAction('settings.validateGitHubApp', {
        companyId: COMPANY_ID,
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        [field]: PRIVATE_KEY_PEM
      }),
      /Raw credential action payloads are not accepted/
    );
  }
  assert.deepEqual(secretReads, []);
});
