import type { CompanySecretSummary } from './host-secrets.ts';
import type { GitHubSyncPluginConfig, GitHubSyncPluginConfigPatch } from './plugin-config.ts';

/** An error whose message is fixed text written in this plugin, never host or upstream response text. */
export class GitHubAppSaveError extends Error {
  readonly code: string;

  constructor(message: string, code = 'save_failed') {
    super(message);
    this.name = 'GitHubAppSaveError';
    this.code = code;
  }
}

const VALIDATION_ERROR_MESSAGES: Record<string, string> = {
  incomplete_config: 'GitHub App authentication is only partly configured or invalid.',
  ambiguous_scope: 'GitHub App authentication needs a company scope. Open this company and try again.',
  key_unresolved: 'Paperclip could not read the saved GitHub App private key secret. Save the private key again.',
  key_empty: 'The saved GitHub App private key secret is empty. Save the private key again.',
  sign_failed: 'The private key could not be used to sign a token. Paste a valid RSA private key in PEM format.',
  mint_unreachable: 'GitHub could not be reached to create an installation token.',
  mint_unexpected: 'GitHub returned an unexpected answer when creating an installation token.',
  identity_unreachable: 'GitHub could not be reached to read the App identity.',
  identity_unexpected: 'GitHub returned an unexpected answer when reading the App identity.',
  identity_no_slug: 'GitHub did not return the App name.',
  unknown: 'GitHub App validation failed. Check the App id, installation id and private key.'
};

/**
 * Maps an explicit worker error code to fixed client text. Only the code is read from the error:
 * no part of its message is ever shown, so server text cannot reach the operator or a toast.
 */
export function toSafeGitHubAppValidationError(error: unknown): GitHubAppSaveError {
  const message = error instanceof Error ? error.message : '';
  const match = /^github_app_error:([a-z0-9_]{1,40})$/u.exec(message.trim());
  const code = match?.[1] ?? 'unknown';
  const http = /^(mint|identity)_http_(\d{3})$/u.exec(code);
  if (http) {
    const what = http[1] === 'mint' ? 'creating an installation token' : 'reading the App identity';
    return new GitHubAppSaveError(
      `GitHub answered HTTP ${http[2]} when ${what}. Check the App id, installation id and private key.`,
      code
    );
  }
  return new GitHubAppSaveError(VALIDATION_ERROR_MESSAGES[code] ?? VALIDATION_ERROR_MESSAGES.unknown!, code);
}

export interface GitHubAppFormInput {
  appId: string;
  installationId: string;
  privateKey: string;
}

export interface ParsedGitHubAppFormInput {
  appId: number;
  installationId: number;
  privateKey: string;
}

function parsePositiveInteger(value: string, label: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed) || !Number.isSafeInteger(Number(trimmed)) || Number(trimmed) <= 0) {
    throw new GitHubAppSaveError(`Enter the numeric ${label}.`);
  }
  return Number(trimmed);
}

/** Validates the settings form fields before anything is written. */
export function parseGitHubAppFormInput(input: GitHubAppFormInput): ParsedGitHubAppFormInput {
  const privateKey = input.privateKey.trim();
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(privateKey)) {
    throw new GitHubAppSaveError('Paste the GitHub App private key in PEM format (starts with -----BEGIN ... PRIVATE KEY-----).');
  }
  return {
    appId: parsePositiveInteger(input.appId, 'GitHub App id'),
    installationId: parsePositiveInteger(input.installationId, 'installation id'),
    privateKey
  };
}

export function createGitHubAppKeyCandidateSecretName(companyId: string): string {
  const normalizedCompanyId = companyId.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
  return `github_app_key_${normalizedCompanyId}_candidate_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Saves a GitHub App binding the same way the token is saved: stage the private key as a company
 * secret, bind it as a candidate, validate it through the worker (JWT, installation token and App
 * identity), and only then promote it. A bad key never replaces a working setup.
 */
export async function stageValidateAndPromoteGitHubAppBinding(input: {
  companyId: string;
  form: ParsedGitHubAppFormInput;
  createCandidateSecret: (companyId: string, name: string, value: string) => Promise<CompanySecretSummary>;
  bindCandidate: (candidate: CompanySecretSummary) => Promise<void>;
  validateCandidate: (input: {
    companyId: string;
    appId: number;
    installationId: number;
    githubAppPrivateKeyCandidateRef: string;
  }) => Promise<{ login: string }>;
  promoteCandidate: (candidate: CompanySecretSummary, validation: { login: string }) => Promise<void>;
}): Promise<{ candidate: CompanySecretSummary; validation: { login: string } }> {
  let candidate: CompanySecretSummary;
  try {
    candidate = await input.createCandidateSecret(
      input.companyId,
      createGitHubAppKeyCandidateSecretName(input.companyId),
      input.form.privateKey
    );
  } catch {
    // The secret-write request carries the private key; never forward the host's response text.
    throw new GitHubAppSaveError('Paperclip could not save the GitHub App private key as a company secret.');
  }
  try {
    await input.bindCandidate(candidate);
  } catch {
    throw new GitHubAppSaveError('Paperclip could not bind the GitHub App private key to the plugin settings.');
  }
  let validation: { login: string };
  try {
    validation = await input.validateCandidate({
      companyId: input.companyId,
      appId: input.form.appId,
      installationId: input.form.installationId,
      githubAppPrivateKeyCandidateRef: candidate.id
    });
  } catch (error) {
    throw toSafeGitHubAppValidationError(error);
  }
  try {
    await input.promoteCandidate(candidate, validation);
  } catch (error) {
    throw error instanceof GitHubAppSaveError
      ? error
      : new GitHubAppSaveError(UNVERIFIED_MESSAGE, 'unverified');
  }
  return { candidate, validation };
}

type AppConfigView = Pick<GitHubSyncPluginConfig, 'githubAppBindings' | 'githubAppPrivateKeyRefs'>;

interface CompanyAppState {
  appId?: number;
  installationId?: number;
  secretId?: string;
}

function readCompanyAppState(config: AppConfigView, companyId: string): CompanyAppState {
  const binding = config.githubAppBindings?.[companyId];
  const keyRef = config.githubAppPrivateKeyRefs?.[companyId];
  return {
    ...(binding ? { appId: binding.appId, installationId: binding.installationId } : {}),
    ...(keyRef ? { secretId: keyRef.secretId } : {})
  };
}

function sameBinding(left: CompanyAppState, right: CompanyAppState): boolean {
  return left.appId === right.appId && left.installationId === right.installationId;
}

function sameKeyRef(left: CompanyAppState, right: CompanyAppState): boolean {
  return left.secretId === right.secretId;
}

const UNVERIFIED_MESSAGE =
  'Paperclip could not confirm what is saved for the GitHub App, so its state is unverified. Open settings and check the GitHub App before syncing.';

/**
 * Writes the App ids and key ref in one config write (no secret-ref-stripping fallback) and reads
 * the saved config back. Success needs the exact ids and key ref to read back.
 *
 * On any other outcome the function only claims what a readback proved: the previous settings are
 * "kept" or "rolled back" only when a readback shows the previous binding active; a restore is only
 * attempted when the current config is still what this write (or the previous config) produced, so a
 * newer update by someone else is never overwritten with a stale snapshot; everything else is
 * reported as unverified.
 */
export async function promoteGitHubAppBindingWithReadback(input: {
  companyId: string;
  appId: number;
  installationId: number;
  secretId: string;
  readConfig: () => Promise<AppConfigView>;
  patch: (patch: GitHubSyncPluginConfigPatch) => Promise<void>;
}): Promise<void> {
  const { companyId } = input;
  const wanted: CompanyAppState = { appId: input.appId, installationId: input.installationId, secretId: input.secretId };
  const read = async (): Promise<CompanyAppState | null> => {
    try {
      return readCompanyAppState(await input.readConfig(), companyId);
    } catch {
      return null;
    }
  };

  const previous = await read();
  if (!previous) {
    throw new GitHubAppSaveError(UNVERIFIED_MESSAGE, 'unverified');
  }
  const isWanted = (state: CompanyAppState) => sameBinding(state, wanted) && sameKeyRef(state, wanted);
  const isPrevious = (state: CompanyAppState) => sameBinding(state, previous) && sameKeyRef(state, previous);

  let writeFailed = false;
  try {
    await input.patch({
      githubAppBindings: { [companyId]: { appId: input.appId, installationId: input.installationId } },
      githubAppPrivateKeyRefs: { [companyId]: { type: 'secret_ref', secretId: input.secretId } }
    });
  } catch {
    writeFailed = true;
  }

  const current = await read();
  if (!current) {
    throw new GitHubAppSaveError(UNVERIFIED_MESSAGE, 'unverified');
  }
  if (isWanted(current)) {
    return;
  }
  if (writeFailed && isPrevious(current)) {
    throw new GitHubAppSaveError(
      'Paperclip could not save the GitHub App settings. A readback shows the previous settings are unchanged.',
      'not_saved_verified'
    );
  }

  // Restore only when each field is still the previous value or the value this write set. Anything
  // else was changed by someone else since: leave it alone.
  const ours = (field: 'binding' | 'key') => {
    const compare = field === 'binding' ? sameBinding : sameKeyRef;
    return compare(current, previous) || compare(current, wanted);
  };
  if (!ours('binding') || !ours('key')) {
    throw new GitHubAppSaveError(UNVERIFIED_MESSAGE, 'unverified');
  }

  try {
    await input.patch({
      githubAppBindings: {
        [companyId]: previous.appId !== undefined && previous.installationId !== undefined
          ? { appId: previous.appId, installationId: previous.installationId }
          : null
      },
      githubAppPrivateKeyRefs: {
        [companyId]: previous.secretId !== undefined ? { type: 'secret_ref', secretId: previous.secretId } : null
      }
    });
  } catch {
    // The readback below decides what can be claimed.
  }
  const restored = await read();
  if (restored && isPrevious(restored)) {
    throw new GitHubAppSaveError(
      'Paperclip did not keep the GitHub App settings as saved. A readback shows the previous settings were restored.',
      'rolled_back_verified'
    );
  }
  throw new GitHubAppSaveError(UNVERIFIED_MESSAGE, 'unverified');
}

/**
 * While a GitHub App is active the saved token is only a fallback: saving one must keep the App bot
 * as the stored and displayed identity instead of replacing it with the token owner.
 */
export function buildTokenSaveRegistration(input: {
  companyId: string;
  secretId: string;
  login: string;
  appAuthActive: boolean;
}): Record<string, unknown> {
  return {
    companyId: input.companyId,
    githubTokenRefs: { [input.companyId]: input.secretId },
    ...(input.appAuthActive ? {} : { githubTokenLogin: input.login })
  };
}

export function describeTokenSaved(input: { login: string; appAuthActive: boolean }): {
  title: string;
  body: string;
  tone: 'success';
} {
  return input.appAuthActive
    ? {
        title: 'Token saved',
        body: 'GitHub App authentication stays active; this token is only used if the App binding is removed.',
        tone: 'success'
      }
    : { title: `Authenticated as ${input.login}`, body: 'Token saved.', tone: 'success' };
}

/**
 * Binds the staged key as a candidate ref. The write must never use the secret-ref-stripping
 * compatibility retry: on a host that refuses secret refs that retry would drop the company's
 * existing working token and board refs before validation has even run.
 */
export async function bindGitHubAppKeyCandidate(input: {
  companyId: string;
  secretId: string;
  patch: (patch: GitHubSyncPluginConfigPatch, options: { allowSecretRefStripFallback: false }) => Promise<void>;
}): Promise<void> {
  await input.patch(
    { githubAppPrivateKeyCandidateRefs: { [input.companyId]: { type: 'secret_ref', secretId: input.secretId } } },
    { allowSecretRefStripFallback: false }
  );
}
