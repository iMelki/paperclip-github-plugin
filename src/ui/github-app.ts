import type { CompanySecretSummary } from './host-secrets.ts';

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
    throw new Error(`Enter the numeric ${label}.`);
  }
  return Number(trimmed);
}

/** Validates the settings form fields before anything is written. */
export function parseGitHubAppFormInput(input: GitHubAppFormInput): ParsedGitHubAppFormInput {
  const privateKey = input.privateKey.trim();
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(privateKey)) {
    throw new Error('Paste the GitHub App private key in PEM format (starts with -----BEGIN ... PRIVATE KEY-----).');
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
  const candidate = await input.createCandidateSecret(
    input.companyId,
    createGitHubAppKeyCandidateSecretName(input.companyId),
    input.form.privateKey
  );
  await input.bindCandidate(candidate);
  const validation = await input.validateCandidate({
    companyId: input.companyId,
    appId: input.form.appId,
    installationId: input.form.installationId,
    githubAppPrivateKeyCandidateRef: candidate.id
  });
  await input.promoteCandidate(candidate, validation);
  return { candidate, validation };
}
