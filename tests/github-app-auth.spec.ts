// GitHub App authentication: JWT claims and signature, installation token caching and refresh,
// fail-closed minting, bot identity lookup and the guarantee that no secret reaches an error message.
import { strict as assert } from 'node:assert';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import {
  buildGitHubAppCacheKey,
  clearGitHubAppAuthCaches,
  getGitHubAppBotLogin,
  getGitHubAppInstallationToken,
  redactCredentials,
  scrubErrorCredentials,
  looksLikeRawPrivateKeyValue,
  buildSafeGitHubApiError,
  GitHubAppApiError,
  GitHubAppAuthError,
  GITHUB_APP_JWT_BACKDATE_SECONDS,
  GITHUB_APP_JWT_LIFETIME_SECONDS,
  normalizeGitHubAppBinding,
  normalizeGitHubAppBindings,
  signGitHubAppJwt
} from '../src/github-app-auth.ts';

const BINDING = { appId: 424242, installationId: 777 };
const INSTALLATION_TOKEN = 'ghs_installationTokenValue0123456789';
const NOW_MS = Date.UTC(2026, 11, 16, 10, 0, 0);
const REFRESH_MARGIN_MS = 5 * 60_000;

const { privateKey: PRIVATE_KEY_PEM, publicKey: PUBLIC_KEY_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const PRIVATE_KEY_BODY = PRIVATE_KEY_PEM.split('\n')[1] ?? '';

interface FetchCall {
  url: string;
  method: string;
  authorization: string | null;
  headers: Headers;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function withFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
  run: (calls: FetchCall[]) => Promise<void>
): () => Promise<void> {
  return async () => {
    clearGitHubAppAuthCaches();
    const originalFetch = globalThis.fetch;
    const calls: FetchCall[] = [];
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const call: FetchCall = {
        url: String(input),
        method: (init?.method ?? 'GET').toUpperCase(),
        authorization: headers.get('authorization'),
        headers
      };
      calls.push(call);
      return handler(call);
    };
    try {
      await run(calls);
    } finally {
      globalThis.fetch = originalFetch;
      clearGitHubAppAuthCaches();
    }
  };
}

function decodeJwt(jwt: string): { header: Record<string, unknown>; claims: Record<string, unknown>; signingInput: string; signature: Buffer } {
  const [header, claims, signature] = jwt.split('.');
  assert.ok(header && claims && signature, 'a JWT has three segments');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<string, unknown>,
    signingInput: `${header}.${claims}`,
    signature: Buffer.from(signature, 'base64url')
  };
}

const keyReader = () => async () => PRIVATE_KEY_PEM;

test('the App JWT is RS256 with iat 60 s back, exp 9 min ahead and iss set to the app id', () => {
  const jwt = signGitHubAppJwt({ appId: BINDING.appId, privateKeyPem: PRIVATE_KEY_PEM, nowMs: NOW_MS });
  const decoded = decodeJwt(jwt);
  const nowSeconds = NOW_MS / 1000;

  assert.deepEqual(decoded.header, { alg: 'RS256', typ: 'JWT' });
  assert.equal(GITHUB_APP_JWT_BACKDATE_SECONDS, 60);
  assert.equal(GITHUB_APP_JWT_LIFETIME_SECONDS, 540);
  assert.equal(decoded.claims.iat, nowSeconds - 60);
  assert.equal(decoded.claims.exp, nowSeconds + 9 * 60);
  assert.equal(decoded.claims.iss, BINDING.appId);

  const verifier = createVerify('RSA-SHA256').update(decoded.signingInput);
  assert.equal(verifier.verify(createPublicKey(PUBLIC_KEY_PEM), decoded.signature), true, 'signature verifies with the public key');

  const tampered = createVerify('RSA-SHA256').update(`${decoded.signingInput}x`);
  assert.equal(tampered.verify(createPublicKey(PUBLIC_KEY_PEM), decoded.signature), false, 'a changed payload does not verify');
});

test('an unusable private key fails with a fixed message that does not echo the key', () => {
  const badKey = '-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5IGF0IGFsbA==\n-----END PRIVATE KEY-----';
  assert.throws(
    () => signGitHubAppJwt({ appId: BINDING.appId, privateKeyPem: badKey, nowMs: NOW_MS }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubAppAuthError);
      assert.match(error.message, /private key could not be used to sign/);
      assert.ok(!error.message.includes('bm90IGEga2V5'));
      return true;
    }
  );
});

test('minting posts to the installation endpoint with the App JWT as a bearer', withFetch(
  () => jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(NOW_MS + 3_600_000).toISOString() }, 201),
  async (calls) => {
    const token = await getGitHubAppInstallationToken({
      cacheKey: 'k1',
      binding: BINDING,
      getPrivateKey: keyReader(),
      nowMs: NOW_MS
    });

    assert.equal(token, INSTALLATION_TOKEN);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'POST');
    assert.equal(calls[0]?.url, 'https://api.github.com/app/installations/777/access_tokens');
    const jwt = (calls[0]?.authorization ?? '').replace(/^Bearer /, '');
    assert.ok((calls[0]?.authorization ?? '').startsWith('Bearer '));
    const decoded = decodeJwt(jwt);
    assert.equal(decoded.claims.iss, BINDING.appId);
    assert.equal(createVerify('RSA-SHA256').update(decoded.signingInput).verify(createPublicKey(PUBLIC_KEY_PEM), decoded.signature), true);
  }
));

test('the installation token is cached until 5 minutes before expires_at, then refreshed', withFetch(
  () => jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(NOW_MS + 3_600_000).toISOString() }, 201),
  async (calls) => {
    let keyReads = 0;
    const params = {
      cacheKey: 'k2',
      binding: BINDING,
      getPrivateKey: async () => {
        keyReads += 1;
        return PRIVATE_KEY_PEM;
      }
    };
    const expiresAtMs = NOW_MS + 3_600_000;

    await getGitHubAppInstallationToken({ ...params, nowMs: NOW_MS });
    await getGitHubAppInstallationToken({ ...params, nowMs: NOW_MS + 30 * 60_000 });
    await getGitHubAppInstallationToken({ ...params, nowMs: expiresAtMs - REFRESH_MARGIN_MS - 1 });
    assert.equal(calls.length, 1, 'still cached just before the refresh margin');
    assert.equal(keyReads, 3, 'the private key secret is resolved through the host on every call, cache hit or not');

    await getGitHubAppInstallationToken({ ...params, nowMs: expiresAtMs - REFRESH_MARGIN_MS });
    assert.equal(calls.length, 2, 'refreshed once the 5 minute margin is reached');
    assert.equal(keyReads, 4);
  }
));

test('concurrent callers share one mint request', withFetch(
  async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(NOW_MS + 3_600_000).toISOString() }, 201);
  },
  async (calls) => {
    const params = { cacheKey: 'k3', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS };
    const tokens = await Promise.all([1, 2, 3].map(() => getGitHubAppInstallationToken(params)));
    assert.deepEqual(tokens, [INSTALLATION_TOKEN, INSTALLATION_TOKEN, INSTALLATION_TOKEN]);
    assert.equal(calls.length, 1);
  }
));

test('a mint failure fails closed, is not cached and carries no secret', withFetch(
  () => jsonResponse({ message: `Bad credentials ${INSTALLATION_TOKEN} ${PRIVATE_KEY_BODY}` }, 401),
  async (calls) => {
    const params = { cacheKey: 'k4', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS };
    const failure = await getGitHubAppInstallationToken(params).then(
      () => null,
      (error: unknown) => error
    );

    assert.ok(failure instanceof GitHubAppAuthError);
    assert.match(failure.message, /HTTP 401/);
    const jwt = (calls[0]?.authorization ?? '').replace(/^Bearer /, '');
    for (const secret of [jwt, PRIVATE_KEY_PEM, PRIVATE_KEY_BODY, INSTALLATION_TOKEN]) {
      assert.ok(!failure.message.includes(secret), 'the error must not contain a secret');
      assert.ok(!String(failure.stack).includes(secret), 'the stack must not contain a secret');
    }

    await getGitHubAppInstallationToken(params).catch(() => undefined);
    assert.equal(calls.length, 2, 'a failed mint is retried, never cached');
  }
));

test('a network failure and a malformed response both fail closed', async () => {
  clearGitHubAppAuthCaches();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      throw new Error(`socket closed ${PRIVATE_KEY_BODY}`);
    };
    await assert.rejects(
      getGitHubAppInstallationToken({ cacheKey: 'k5', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS }),
      (error: unknown) => {
        assert.ok(error instanceof GitHubAppAuthError);
        assert.match(error.message, /could not be reached/);
        assert.ok(!error.message.includes(PRIVATE_KEY_BODY));
        return true;
      }
    );

    globalThis.fetch = async () => jsonResponse({ token: '', expires_at: 'not a date' }, 201);
    await assert.rejects(
      getGitHubAppInstallationToken({ cacheKey: 'k6', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS }),
      /unexpected response/
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearGitHubAppAuthCaches();
  }
});

test('a private key that cannot be read fails before any GitHub call', withFetch(
  () => jsonResponse({}, 500),
  async (calls) => {
    await assert.rejects(
      getGitHubAppInstallationToken({
        cacheKey: 'k7',
        binding: BINDING,
        getPrivateKey: async () => {
          throw new GitHubAppAuthError('Unable to resolve the configured GitHub App private key secret.');
        },
        nowMs: NOW_MS
      }),
      /Unable to resolve the configured GitHub App private key secret/
    );
    assert.equal(calls.length, 0);
  }
));

test('the bot identity is <slug>[bot] from GET /app with the App JWT and is cached', withFetch(
  () => jsonResponse({ slug: 'example-sync-app', id: BINDING.appId }),
  async (calls) => {
    const params = { cacheKey: 'k8', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS };
    assert.equal(await getGitHubAppBotLogin(params), 'example-sync-app[bot]');
    assert.equal(await getGitHubAppBotLogin(params), 'example-sync-app[bot]');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[0]?.url, 'https://api.github.com/app');
    assert.equal(decodeJwt((calls[0]?.authorization ?? '').replace(/^Bearer /, '')).claims.iss, BINDING.appId);
  }
));

test('a missing App slug fails closed', withFetch(
  () => jsonResponse({ id: BINDING.appId }),
  async () => {
    await assert.rejects(
      getGitHubAppBotLogin({ cacheKey: 'k9', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS }),
      /did not return the App slug/
    );
  }
));

test('binding normalization accepts numeric ids and rejects partial or invalid bindings', () => {
  assert.deepEqual(normalizeGitHubAppBinding({ appId: 12, installationId: '34' }), { appId: 12, installationId: 34 });
  assert.equal(normalizeGitHubAppBinding({ appId: 12 }), undefined);
  assert.equal(normalizeGitHubAppBinding({ appId: -1, installationId: 3 }), undefined);
  assert.equal(normalizeGitHubAppBinding({ appId: 1.5, installationId: 3 }), undefined);
  assert.deepEqual(normalizeGitHubAppBindings({ 'company-1': { appId: 1, installationId: 2 }, bad: { appId: 'x' } }), {
    'company-1': { appId: 1, installationId: 2 }
  });
  assert.equal(normalizeGitHubAppBindings({}), undefined);
  assert.notEqual(
    buildGitHubAppCacheKey('company-1', BINDING, 'secret-a'),
    buildGitHubAppCacheKey('company-1', BINDING, 'secret-b')
  );
});

test('a cache hit needs the key secret to still resolve: a removed secret stops token use', withFetch(
  () => jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(NOW_MS + 3_600_000).toISOString() }, 201),
  async (calls) => {
    const params = { cacheKey: 'k10', binding: BINDING, nowMs: NOW_MS };
    await getGitHubAppInstallationToken({ ...params, getPrivateKey: keyReader() });
    await assert.rejects(
      getGitHubAppInstallationToken({
        ...params,
        getPrivateKey: async () => {
          throw new GitHubAppAuthError('Unable to resolve the configured GitHub App private key secret.');
        }
      }),
      /Unable to resolve/
    );
    assert.equal(calls.length, 1);
  }
));

test('a rotated key value under the same secret ref never reuses the old token', withFetch(
  () => jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(NOW_MS + 3_600_000).toISOString() }, 201),
  async (calls) => {
    const { privateKey: otherKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const params = { cacheKey: 'k11', binding: BINDING, nowMs: NOW_MS };
    await getGitHubAppInstallationToken({ ...params, getPrivateKey: keyReader() });
    await getGitHubAppInstallationToken({ ...params, getPrivateKey: async () => otherKey });
    assert.equal(calls.length, 2);
  }
));

test('an uncached (candidate) validation neither reads nor writes the token cache', withFetch(
  () => jsonResponse({ token: INSTALLATION_TOKEN, expires_at: new Date(NOW_MS + 3_600_000).toISOString() }, 201),
  async (calls) => {
    const params = { cacheKey: 'k12', binding: BINDING, getPrivateKey: keyReader(), nowMs: NOW_MS };
    await getGitHubAppInstallationToken({ ...params, useCache: false });
    await getGitHubAppInstallationToken({ ...params, useCache: false });
    assert.equal(calls.length, 2, 'every uncached call mints');
    await getGitHubAppInstallationToken(params);
    assert.equal(calls.length, 3, 'the active binding did not see a cached candidate token');
  }
));

test('an older in-flight mint cannot evict a newer one or write a stale cache entry', async () => {
  clearGitHubAppAuthCaches();
  const originalFetch = globalThis.fetch;
  const gates: Array<() => void> = [];
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    await new Promise<void>((resolve) => gates.push(resolve));
    return jsonResponse({ token: `${INSTALLATION_TOKEN}${fetches}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
  };
  try {
    const params = { cacheKey: 'k13', binding: BINDING, getPrivateKey: keyReader() };
    const first = getGitHubAppInstallationToken(params);
    await new Promise((resolve) => setTimeout(resolve, 20));
    clearGitHubAppAuthCaches();
    const second = getGitHubAppInstallationToken(params);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetches, 2);

    gates[0]?.();
    await first;
    const third = getGitHubAppInstallationToken(params);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetches, 2, 'the third caller joins the newer in-flight mint');
    gates[1]?.();
    await Promise.all([second, third]);
  } finally {
    globalThis.fetch = originalFetch;
    clearGitHubAppAuthCaches();
  }
});

test('credentials are scrubbed from upstream errors in place, keeping status and headers', () => {
  const error = Object.assign(new Error(`failed with ${INSTALLATION_TOKEN} and ghs_abcdefghijklmnopqrstuvwxyz0123`), {
    status: 500,
    response: { status: 500, headers: { 'x-github-request-id': 'ABC' }, data: { message: `echo ${INSTALLATION_TOKEN}`, errors: [{ message: PRIVATE_KEY_PEM }] } }
  });
  scrubErrorCredentials(error, [INSTALLATION_TOKEN]);
  const rendered = JSON.stringify({ message: error.message, stack: error.stack, response: error.response });
  assert.ok(!rendered.includes(INSTALLATION_TOKEN));
  assert.ok(!rendered.includes('ghs_abcdefghij'));
  assert.ok(!rendered.includes('BEGIN PRIVATE KEY'));
  assert.equal(error.status, 500);
  assert.equal(error.response.headers['x-github-request-id'], 'ABC');
  assert.equal(redactCredentials('a ghp_abcdefghijklmnopqrstu b'), 'a [REDACTED] b');
});

test('a raw PEM or multi-word value is not a secret ref', () => {
  assert.equal(looksLikeRawPrivateKeyValue(PRIVATE_KEY_PEM), true);
  assert.equal(looksLikeRawPrivateKeyValue('-----BEGIN RSA PRIVATE KEY-----'), true);
  assert.equal(looksLikeRawPrivateKeyValue('two words'), true);
  assert.equal(looksLikeRawPrivateKeyValue('11111111-2222-4333-8444-555555555555'), false);
  assert.equal(looksLikeRawPrivateKeyValue('app-key-secret'), false);
});

test('the safe API error is rebuilt from validated fields and carries no injected text', () => {
  const bait = 'free text bait';
  const upstream = Object.assign(new Error(`${bait} ${INSTALLATION_TOKEN} rate limit`), {
    status: 403,
    request: { headers: { authorization: `token ${INSTALLATION_TOKEN}` }, url: bait },
    response: {
      status: 403,
      url: bait,
      headers: {
        'x-github-request-id': `${INSTALLATION_TOKEN}`,
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1800000000',
        'x-accepted-github-permissions': `issues=write; ${bait}`,
        'x-custom-echo': bait
      },
      data: {
        message: `${bait} rate limit`,
        errors: [
          { resource: bait, field: bait, code: bait, message: bait },
          { resource: 'PullRequest', field: 'head', code: 'invalid', message: bait },
          { resource: INSTALLATION_TOKEN, field: 'ghs_abcdefghijklmnopqrstuvwxyz0123', code: 'custom' }
        ]
      }
    }
  });
  const safe = buildSafeGitHubApiError(upstream, { method: 'GET', path: `/repos/o/r/issues/${bait}` }, [INSTALLATION_TOKEN]);

  assert.ok(safe instanceof GitHubAppApiError);
  assert.notEqual(safe, upstream);
  const rendered = JSON.stringify({ message: safe.message, stack: safe.stack, own: { ...safe } });
  for (const text of [bait, INSTALLATION_TOKEN, 'ghs_abcdefghij', 'x-custom-echo']) {
    assert.ok(!rendered.includes(text), `${text} must not survive`);
  }
  assert.equal(safe.status, 403);
  assert.equal(safe.path, '[redacted-path]');
  assert.equal(safe.requestId, undefined, 'a request id that is not a plain id is dropped');
  assert.equal(safe.response.headers['x-ratelimit-remaining'], '0');
  assert.equal(safe.response.headers['x-ratelimit-reset'], '1800000000');
  assert.match(safe.message, /rate limit/, 'the rate-limit signal survives as a fixed phrase');
  assert.deepEqual(safe.response.data.errors, [{ resource: 'PullRequest', field: 'head', code: 'invalid' }, { code: 'custom' }]);
});

test('inherited object property names are not accepted as allow-listed headers', () => {
  const headers = Object.assign(Object.create(null) as Record<string, string>, {
    constructor: 'function Object() { [native code] }',
    __proto__x: 'x',
    toString: '1',
    hasOwnProperty: '1',
    'x-ratelimit-remaining': '0'
  });
  const safe = buildSafeGitHubApiError({ status: 403, response: { status: 403, headers } }, { method: 'GET', path: '/repos/o/r' });
  assert.deepEqual(Object.keys(safe.response.headers), ['x-ratelimit-remaining']);
  const plain = buildSafeGitHubApiError(
    { status: 403, response: { status: 403, headers: JSON.parse('{"__proto__":"1","constructor":"1","x-ratelimit-reset":"5"}') } },
    { method: 'GET', path: '/repos/o/r' }
  );
  assert.deepEqual(Object.keys(plain.response.headers), ['x-ratelimit-reset']);
});
