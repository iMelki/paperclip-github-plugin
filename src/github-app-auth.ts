import { createHash, createSign } from 'node:crypto';

/**
 * Native GitHub App authentication.
 *
 * A company can bind a GitHub App (app id, installation id, private key secret ref). The worker then
 * signs a short-lived RS256 JWT, exchanges it for an installation access token and uses that token
 * wherever it used the saved personal access token. Nothing here logs, returns or stores the private
 * key, the JWT or the installation token: every error message is fixed, non-secret text.
 */

export interface GitHubAppBinding {
  appId: number;
  installationId: number;
}

export type GitHubAppBindings = Record<string, GitHubAppBinding>;

export const GITHUB_APP_JWT_BACKDATE_SECONDS = 60;
export const GITHUB_APP_JWT_LIFETIME_SECONDS = 9 * 60;
export const GITHUB_APP_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const GITHUB_APP_REQUEST_TIMEOUT_MS = 20_000;
const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_APP_API_VERSION = '2026-03-10';
const GITHUB_APP_USER_AGENT = 'paperclip-github-plugin';

/** An error whose message is safe to show to operators and write to logs. */
export class GitHubAppAuthError extends Error {
  /** Stable machine code (`mint_http_401`, `key_unresolved`, ...). Clients map codes to their own fixed text. */
  readonly code: string;

  constructor(message: string, code = 'unknown') {
    super(message);
    this.name = 'GitHubAppAuthError';
    this.code = code;
  }
}

/** True for a pasted PEM private key or any multi-token value: a secret id is one plain token. */
export function looksLikeRawPrivateKeyValue(value: string): boolean {
  const trimmed = value.trim();
  return /-----BEGIN[\s\S]*?PRIVATE KEY/iu.test(trimmed) || /\s/u.test(trimmed);
}

export function isGitHubAppAuthError(error: unknown): error is GitHubAppAuthError {
  return error instanceof GitHubAppAuthError;
}

function normalizePositiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function normalizeGitHubAppBinding(value: unknown): GitHubAppBinding | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const appId = normalizePositiveInteger(record.appId);
  const installationId = normalizePositiveInteger(record.installationId);
  return appId && installationId ? { appId, installationId } : undefined;
}

export function normalizeGitHubAppBindings(value: unknown): GitHubAppBindings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, binding]) => {
      const normalizedCompanyId = companyId.trim();
      const normalizedBinding = normalizeGitHubAppBinding(binding);
      return normalizedCompanyId && normalizedBinding ? [normalizedCompanyId, normalizedBinding] as const : null;
    })
    .filter((entry): entry is readonly [string, GitHubAppBinding] => entry !== null);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

/** Builds the RS256 App JWT. `nowMs` is injectable so tests can assert the exact claims. */
export function signGitHubAppJwt(params: { appId: number; privateKeyPem: string; nowMs?: number }): string {
  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      iat: nowSeconds - GITHUB_APP_JWT_BACKDATE_SECONDS,
      exp: nowSeconds + GITHUB_APP_JWT_LIFETIME_SECONDS,
      iss: params.appId
    })
  );
  const signingInput = `${header}.${payload}`;
  try {
    const signature = createSign('RSA-SHA256').update(signingInput).sign(params.privateKeyPem);
    return `${signingInput}.${base64Url(signature)}`;
  } catch {
    // The underlying error is dropped on purpose: it must never carry key material.
    throw new GitHubAppAuthError(
      'The GitHub App private key could not be used to sign a token. Save a valid RSA private key in PEM format.',
      'sign_failed'
    );
  }
}

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

// Bumped by every cache clear so a mint or lookup that started before the clear cannot write its result back.
let cacheGeneration = 0;
const installationTokenCache = new Map<string, CachedInstallationToken>();
const installationTokenInFlight = new Map<string, Promise<string>>();
const appSlugCache = new Map<string, string>();
const appSlugInFlight = new Map<string, Promise<string>>();

// Installation tokens this worker minted and still holds. The Octokit layer uses it to recognise an
// App-authenticated client so it can log structured diagnostics and scrub errors instead of
// forwarding upstream error text.
const liveInstallationTokens = new Map<string, number>();

function rememberInstallationToken(token: string, expiresAtMs: number): void {
  const now = Date.now();
  for (const [known, expiresAt] of liveInstallationTokens) {
    if (expiresAt < now) {
      liveInstallationTokens.delete(known);
    }
  }
  liveInstallationTokens.set(token, expiresAtMs + 60_000);
}

export function isGitHubAppInstallationToken(token: string): boolean {
  return liveInstallationTokens.has(token);
}

const CREDENTIAL_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
];

export function redactCredentials(value: string, knownSecrets: readonly string[] = []): string {
  let result = value;
  for (const secret of knownSecrets) {
    if (secret) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

function scrubValue(value: unknown, secrets: readonly string[], depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactCredentials(value, secrets);
  }
  if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      value[index] = scrubValue(entry, secrets, depth + 1, seen);
    });
    return value;
  }
  for (const key of Object.keys(value)) {
    try {
      (value as Record<string, unknown>)[key] = scrubValue((value as Record<string, unknown>)[key], secrets, depth + 1, seen);
    } catch {
      // Read-only property: leave it.
    }
  }
  return value;
}

/**
 * Removes credentials from an upstream error in place (message, stack, response body and headers)
 * before it is logged, stored or rethrown. Status and headers needed for control flow are kept.
 */
export function scrubErrorCredentials(error: unknown, knownSecrets: readonly string[]): void {
  if (!error || typeof error !== 'object') {
    return;
  }
  const record = error as { message?: unknown; stack?: unknown };
  try {
    if (typeof record.message === 'string') {
      record.message = redactCredentials(record.message, knownSecrets);
    }
    if (typeof record.stack === 'string') {
      record.stack = redactCredentials(record.stack, knownSecrets);
    }
  } catch {
    // Non-writable fields are left as they are.
  }
  scrubValue((error as { response?: unknown }).response, knownSecrets, 0, new WeakSet());
  scrubValue((error as { request?: unknown }).request, knownSecrets, 0, new WeakSet());
}

const SAFE_ERROR_KEYWORDS = [
  'rate limit',
  'resource not accessible',
  'not accessible by',
  'expected head sha',
  'merge conflict',
  'conflict',
  'could not resolve to a pullrequest'
] as const;
// Each allow-listed header is validated against its own strict grammar, so a header cannot carry free text.
const SAFE_HEADER_GRAMMAR: Record<string, RegExp> = {
  'retry-after': /^\d{1,12}$/,
  'x-ratelimit-remaining': /^\d{1,12}$/,
  'x-ratelimit-reset': /^\d{1,12}$/,
  'x-ratelimit-resource': /^[a-z_]{1,30}$/,
  'x-github-request-id': /^[A-Za-z0-9:-]{1,64}$/,
  'x-accepted-github-permissions': /^[a-z_]{1,40}=(?:read|write|admin)(?:[;,] ?[a-z_]{1,40}=(?:read|write|admin)){0,30}$/,
  'x-accepted-oauth-scopes': /^[a-z_:]{1,40}(?:, ?[a-z_:]{1,40}){0,30}$/
};
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,29}$/;
const SAFE_ERROR_CODES = new Set(['missing', 'missing_field', 'invalid', 'already_exists', 'unprocessable', 'custom']);
const SAFE_REQUEST_ID = /^[A-Za-z0-9:-]{1,64}$/;
const SAFE_REQUEST_PATH = /^[A-Za-z0-9/_.:-]{0,300}$/;

/** An App-authenticated API failure rebuilt from validated fields only. The original error is never kept. */
export class GitHubAppApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly requestId?: string;
  readonly response: { status: number; headers: Record<string, string>; data: { message: string; errors: Array<Record<string, string>> } };

  constructor(fields: {
    status: number;
    method: string;
    path: string;
    requestId?: string;
    headers: Record<string, string>;
    message: string;
    errors: Array<Record<string, string>>;
  }) {
    super(fields.message);
    this.name = 'GitHubAppApiError';
    this.status = fields.status;
    this.method = fields.method;
    this.path = fields.path;
    if (fields.requestId) {
      this.requestId = fields.requestId;
    }
    this.response = {
      status: fields.status,
      headers: fields.headers,
      data: { message: fields.message, errors: fields.errors }
    };
  }
}

function isCredentialLike(text: string, knownSecrets: readonly string[]): boolean {
  return redactCredentials(text, knownSecrets) !== text;
}

function readHeaders(raw: unknown, knownSecrets: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') {
    return out;
  }
  const entries: Array<[string, unknown]> =
    typeof Headers !== 'undefined' && raw instanceof Headers
      ? [...raw.entries()]
      : Object.entries(raw as Record<string, unknown>);
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    const grammar = Object.hasOwn(SAFE_HEADER_GRAMMAR, key) ? SAFE_HEADER_GRAMMAR[key] : undefined;
    if (grammar && (typeof value === 'string' || typeof value === 'number')) {
      const text = String(value).trim();
      if (grammar.test(text) && !isCredentialLike(text, knownSecrets)) {
        out[key] = text;
      }
    }
  }
  return out;
}

/**
 * Builds the error thrown to callers for a failed API request made with an installation token. Only
 * a validated status, method, path, request id, allow-listed headers and fixed phrases derived from
 * a fixed keyword list are copied. Free text from the upstream error (message, body, stack, request)
 * is only ever inspected, never forwarded.
 */
export function buildSafeGitHubApiError(
  error: unknown,
  request: { method: unknown; path: unknown },
  knownSecrets: readonly string[] = []
): GitHubAppApiError {
  const source = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const response = (source.response && typeof source.response === 'object' ? source.response : {}) as Record<string, unknown>;
  const rawStatus = typeof source.status === 'number' ? source.status : response.status;
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : 0;
  const method = typeof request.method === 'string' && /^[A-Z]{3,7}$/.test(request.method) ? request.method : 'UNKNOWN';
  const path = typeof request.path === 'string' && SAFE_REQUEST_PATH.test(request.path) && !isCredentialLike(request.path, knownSecrets) ? request.path : '[redacted-path]';
  const headers = readHeaders(response.headers, knownSecrets);

  let inspected = '';
  try {
    inspected = [
      typeof source.message === 'string' ? source.message : '',
      response.data && typeof response.data === 'object' && typeof (response.data as { message?: unknown }).message === 'string'
        ? (response.data as { message: string }).message
        : ''
    ].join(' ').toLowerCase();
  } catch {
    inspected = '';
  }
  const phrases = SAFE_ERROR_KEYWORDS.filter((keyword) => inspected.includes(keyword));

  const errors: Array<Record<string, string>> = [];
  const rawErrors = response.data && typeof response.data === 'object' ? (response.data as { errors?: unknown }).errors : undefined;
  if (Array.isArray(rawErrors)) {
    for (const entry of rawErrors.slice(0, 10)) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const safe: Record<string, string> = {};
      for (const key of ['resource', 'field', 'code'] as const) {
        const value = (entry as Record<string, unknown>)[key];
        if (typeof value !== 'string' || isCredentialLike(value, knownSecrets)) {
          continue;
        }
        if (key === 'code' ? SAFE_ERROR_CODES.has(value) : SAFE_NAME.test(value)) {
          safe[key] = value;
        }
      }
      if (Object.keys(safe).length > 0) {
        errors.push(safe);
      }
    }
  }

  const requestIdCandidate = headers['x-github-request-id'];
  return new GitHubAppApiError({
    status,
    method,
    path,
    ...(requestIdCandidate && SAFE_REQUEST_ID.test(requestIdCandidate) ? { requestId: requestIdCandidate } : {}),
    headers,
    message: `GitHub API request failed (HTTP ${status || 'unknown'}).${phrases.length > 0 ? ` ${phrases.join('; ')}.` : ''}`,
    errors
  });
}

export function clearGitHubAppAuthCaches(): void {
  cacheGeneration += 1;
  // liveInstallationTokens is kept on purpose: clients built from a token minted before the clear still need scrubbing.
  installationTokenCache.clear();
  installationTokenInFlight.clear();
  appSlugCache.clear();
  appSlugInFlight.clear();
}

export function buildGitHubAppCacheKey(companyId: string, binding: GitHubAppBinding, secretRef: string): string {
  return `${companyId}|${binding.appId}|${binding.installationId}|${secretRef}`;
}

async function githubAppRequest(
  jwt: string,
  method: 'GET' | 'POST',
  path: string,
  failureMessage: string,
  kind: 'mint' | 'identity'
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API_ORIGIN}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${jwt}`,
        'x-github-api-version': GITHUB_APP_API_VERSION,
        'user-agent': GITHUB_APP_USER_AGENT
      },
      signal: AbortSignal.timeout(GITHUB_APP_REQUEST_TIMEOUT_MS)
    });
  } catch {
    throw new GitHubAppAuthError(`${failureMessage} GitHub could not be reached.`, `${kind}_unreachable`);
  }

  if (!response.ok) {
    throw new GitHubAppAuthError(
      `${failureMessage} GitHub answered HTTP ${response.status}. Check the App id, installation id and private key.`,
      `${kind}_http_${Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 0}`
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new GitHubAppAuthError(`${failureMessage} GitHub returned an unreadable response.`, `${kind}_unexpected`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GitHubAppAuthError(`${failureMessage} GitHub returned an unexpected response.`, `${kind}_unexpected`);
  }
  return body as Record<string, unknown>;
}

async function mintInstallationToken(
  binding: GitHubAppBinding,
  privateKeyPem: string,
  nowMs: number
): Promise<CachedInstallationToken> {
  const jwt = signGitHubAppJwt({ appId: binding.appId, privateKeyPem, nowMs });
  const body = await githubAppRequest(
    jwt,
    'POST',
    `/app/installations/${binding.installationId}/access_tokens`,
    'GitHub App installation token request failed.',
    'mint'
  );
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const expiresAtMs = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : Number.NaN;
  if (!token || Number.isNaN(expiresAtMs)) {
    throw new GitHubAppAuthError('GitHub App installation token request failed. GitHub returned an unexpected response.', 'mint_unexpected');
  }
  return { token, expiresAtMs };
}

function fingerprintPrivateKey(privateKeyPem: string): string {
  return createHash('sha256').update(privateKeyPem).digest('hex').slice(0, 16);
}

/**
 * Returns an installation token for the active binding. The private key secret is resolved through
 * the host on EVERY call, so a removed, disabled or unbound secret stops token use immediately even
 * when a token is cached. The cache is keyed by the binding ids, the key secret ref and a fingerprint
 * of the resolved key (the key revision), so a rotated or replaced key never reuses an old token.
 * A token is reused until five minutes before it expires.
 *
 * `useCache: false` is for candidate validation: it mints a throwaway token and neither reads nor
 * writes the cache, so a candidate can never make the active binding look healthy.
 */
export async function getGitHubAppInstallationToken(params: {
  cacheKey: string;
  binding: GitHubAppBinding;
  getPrivateKey: () => Promise<string>;
  nowMs?: number;
  useCache?: boolean;
}): Promise<string> {
  const nowMs = params.nowMs ?? Date.now();
  const privateKeyPem = await params.getPrivateKey();
  if (params.useCache === false) {
    return (await mintInstallationToken(params.binding, privateKeyPem, nowMs)).token;
  }

  const cacheKey = `${params.cacheKey}|${fingerprintPrivateKey(privateKeyPem)}`;
  const cached = installationTokenCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs - GITHUB_APP_TOKEN_REFRESH_MARGIN_MS) {
    return cached.token;
  }

  const inFlight = installationTokenInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const generation = cacheGeneration;
  const mint = (async () => {
    const minted = await mintInstallationToken(params.binding, privateKeyPem, nowMs);
    rememberInstallationToken(minted.token, minted.expiresAtMs);
    if (generation === cacheGeneration) {
      installationTokenCache.set(cacheKey, minted);
    }
    return minted.token;
  })();
  installationTokenInFlight.set(cacheKey, mint);
  try {
    return await mint;
  } finally {
    if (installationTokenInFlight.get(cacheKey) === mint) {
      installationTokenInFlight.delete(cacheKey);
    }
  }
}

/** The App's bot login (`<slug>[bot]`), read from `GET /app` with the App JWT and cached. */
export async function getGitHubAppBotLogin(params: {
  cacheKey: string;
  binding: GitHubAppBinding;
  getPrivateKey: () => Promise<string>;
  nowMs?: number;
  useCache?: boolean;
}): Promise<string> {
  if (params.useCache === false) {
    const privateKeyPem = await params.getPrivateKey();
    const jwt = signGitHubAppJwt({ appId: params.binding.appId, privateKeyPem, nowMs: params.nowMs });
    const body = await githubAppRequest(jwt, 'GET', '/app', 'GitHub App identity lookup failed.', 'identity');
    const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
    if (!slug) {
      throw new GitHubAppAuthError('GitHub App identity lookup failed. GitHub did not return the App slug.', 'identity_no_slug');
    }
    return `${slug}[bot]`;
  }
  const cached = appSlugCache.get(params.cacheKey);
  if (cached) {
    return `${cached}[bot]`;
  }

  const inFlight = appSlugInFlight.get(params.cacheKey);
  if (inFlight) {
    return `${await inFlight}[bot]`;
  }

  const slugGeneration = cacheGeneration;
  const load = (async () => {
    const privateKeyPem = await params.getPrivateKey();
    const jwt = signGitHubAppJwt({ appId: params.binding.appId, privateKeyPem, nowMs: params.nowMs });
    const body = await githubAppRequest(jwt, 'GET', '/app', 'GitHub App identity lookup failed.', 'identity');
    const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
    if (!slug) {
      throw new GitHubAppAuthError('GitHub App identity lookup failed. GitHub did not return the App slug.', 'identity_no_slug');
    }
    if (slugGeneration === cacheGeneration) {
      appSlugCache.set(params.cacheKey, slug);
    }
    return slug;
  })();
  appSlugInFlight.set(params.cacheKey, load);
  try {
    return `${await load}[bot]`;
  } finally {
    if (appSlugInFlight.get(params.cacheKey) === load) {
      appSlugInFlight.delete(params.cacheKey);
    }
  }
}
