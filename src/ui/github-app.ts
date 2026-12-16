import type { CompanySecretSummary } from './host-secrets.ts';
import type { GitHubSyncPluginConfig, GitHubSyncPluginConfigPatch } from './plugin-config.ts';

/** An error whose message is fixed text written in this plugin, never host or upstream response text. */
export class GitHubAppSaveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubAppSaveError';
  }
}

const SAFE_WORKER_MESSAGE_PREFIXES = [
  'GitHub App installation token request failed.',
  'GitHub App identity lookup failed.',
  'Unable to resolve the configured GitHub App private key secret.',
  'The configured GitHub App private key secret resolved to no value.',
  'The GitHub App private key could not be used to sign a token.',
  'GitHub App authentication is'
];

/** Worker validation errors are fixed text; anything else is replaced so host text never reaches a toast. */
export function toSafeGitHubAppValidationError(error: unknown): GitHubAppSaveError {
  const message = error instanceof Error ? error.message : '';
  if (message.length <= 400 && SAFE_WORKER_MESSAGE_PREFIXES.some((prefix) => message.startsWith(prefix))) {
    return new GitHubAppSaveError(message);
  }
  return new GitHubAppSaveError('GitHub App validation failed. Check the App id, installation id and private key.');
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
      : new GitHubAppSaveError('Paperclip could not save the GitHub App settings. The previous settings were kept.');
  }
  return { candidate, validation };
}

type AppConfigView = Pick<GitHubSyncPluginConfig, 'githubAppBindings' | 'githubAppPrivateKeyRefs'>;

/**
 * Writes the App ids and key ref in one config write (no secret-ref-stripping fallback), then reads
 * the saved config back and checks the exact active ids and key ref. If the host refused or did not
 * keep exactly what was written, the previous values for this company are restored and success is
 * never reported.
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
  let previous: AppConfigView;
  try {
    previous = await input.readConfig();
  } catch {
    throw new GitHubAppSaveError('Paperclip could not read the saved plugin settings. The previous settings were kept.');
  }
  const previousBinding = previous.githubAppBindings?.[companyId] ?? null;
  const previousKeyRef = previous.githubAppPrivateKeyRefs?.[companyId] ?? null;

  const restore = async () => {
    try {
      await input.patch({
        githubAppBindings: { [companyId]: previousBinding },
        githubAppPrivateKeyRefs: { [companyId]: previousKeyRef }
      });
    } catch {
      // Best effort: the caller reports the failure either way.
    }
  };

  try {
    await input.patch({
      githubAppBindings: { [companyId]: { appId: input.appId, installationId: input.installationId } },
      githubAppPrivateKeyRefs: { [companyId]: { type: 'secret_ref', secretId: input.secretId } }
    });
  } catch {
    throw new GitHubAppSaveError('Paperclip could not save the GitHub App settings. The previous settings were kept.');
  }

  let saved: AppConfigView;
  try {
    saved = await input.readConfig();
  } catch {
    await restore();
    throw new GitHubAppSaveError('Paperclip could not confirm the saved GitHub App settings, so they were rolled back.');
  }
  const savedBinding = saved.githubAppBindings?.[companyId];
  const savedKeyRef = saved.githubAppPrivateKeyRefs?.[companyId];
  const confirmed =
    savedBinding?.appId === input.appId
    && savedBinding?.installationId === input.installationId
    && savedKeyRef?.secretId === input.secretId;
  if (!confirmed) {
    await restore();
    throw new GitHubAppSaveError('Paperclip did not keep the GitHub App settings exactly as saved, so they were rolled back.');
  }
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
