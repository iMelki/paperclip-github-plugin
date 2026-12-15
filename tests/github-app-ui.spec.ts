// GitHub App settings: form validation, validate-before-promote staging, and plugin config handling
// that must keep the private key ref (a secret_ref binding) while merging company-scoped App ids.
import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  parseGitHubAppFormInput,
  stageValidateAndPromoteGitHubAppBinding
} from '../src/ui/github-app.ts';
import { mergePluginConfig, normalizePluginConfig } from '../src/ui/plugin-config.ts';

const PEM = '-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----';

test('the App form requires numeric ids and a PEM key', () => {
  assert.deepEqual(parseGitHubAppFormInput({ appId: ' 12 ', installationId: '34', privateKey: ` ${PEM}\n` }), {
    appId: 12,
    installationId: 34,
    privateKey: PEM
  });
  assert.throws(() => parseGitHubAppFormInput({ appId: 'abc', installationId: '34', privateKey: PEM }), /GitHub App id/);
  assert.throws(() => parseGitHubAppFormInput({ appId: '12', installationId: '0', privateKey: PEM }), /installation id/);
  assert.throws(() => parseGitHubAppFormInput({ appId: '12', installationId: '34', privateKey: 'ghp_not_a_pem' }), /PEM format/);
});

test('the key is staged, validated, and only then promoted', async () => {
  const order: string[] = [];
  const result = await stageValidateAndPromoteGitHubAppBinding({
    companyId: 'company-1',
    form: { appId: 12, installationId: 34, privateKey: PEM },
    createCandidateSecret: async (_companyId, name, value) => {
      order.push(`create:${name.startsWith('github_app_key_company_1_candidate_')}:${value === PEM}`);
      return { id: 'secret-1', name } as never;
    },
    bindCandidate: async (candidate) => {
      order.push(`bind:${candidate.id}`);
    },
    validateCandidate: async (input) => {
      order.push(`validate:${input.githubAppPrivateKeyCandidateRef}:${input.appId}:${input.installationId}`);
      return { login: 'example-app[bot]' };
    },
    promoteCandidate: async (candidate, validation) => {
      order.push(`promote:${candidate.id}:${validation.login}`);
    }
  });

  assert.deepEqual(order, ['create:true:true', 'bind:secret-1', 'validate:secret-1:12:34', 'promote:secret-1:example-app[bot]']);
  assert.equal(result.validation.login, 'example-app[bot]');
});

test('a key that fails validation is never promoted over a working setup', async () => {
  let promoted = false;
  await assert.rejects(
    stageValidateAndPromoteGitHubAppBinding({
      companyId: 'company-1',
      form: { appId: 12, installationId: 34, privateKey: PEM },
      createCandidateSecret: async () => ({ id: 'secret-1' }) as never,
      bindCandidate: async () => undefined,
      validateCandidate: async () => {
        throw new Error('GitHub answered HTTP 401');
      },
      promoteCandidate: async () => {
        promoted = true;
      }
    }),
    /HTTP 401/
  );
  assert.equal(promoted, false);
});

test('plugin config keeps the App key ref as a binding and merges App ids per company', () => {
  const current = {
    githubAppBindings: { 'company-1': { appId: 1, installationId: 2 } },
    githubAppPrivateKeyRefs: { 'company-1': 'bare-secret-id' },
    githubTokenRefs: { 'company-1': { type: 'secret_ref', secretId: 'token-secret' } }
  };
  const merged = mergePluginConfig(current, {
    githubAppBindings: { 'company-2': { appId: 3, installationId: 4 } },
    githubAppPrivateKeyRefs: { 'company-2': 'key-two' }
  });

  assert.deepEqual(merged.githubAppBindings, {
    'company-1': { appId: 1, installationId: 2 },
    'company-2': { appId: 3, installationId: 4 }
  });
  assert.deepEqual(merged.githubAppPrivateKeyRefs, {
    'company-1': { type: 'secret_ref', secretId: 'bare-secret-id' },
    'company-2': { type: 'secret_ref', secretId: 'key-two' }
  });
  assert.deepEqual(merged.githubTokenRefs, { 'company-1': { type: 'secret_ref', secretId: 'token-secret' } });

  assert.equal(normalizePluginConfig({ githubAppBindings: { 'company-1': { appId: 'x' } } }).githubAppBindings, undefined);
});
