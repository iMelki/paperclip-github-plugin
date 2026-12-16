// GitHub App settings: form validation, validate-before-promote staging, and plugin config handling
// that must keep the private key ref (a secret_ref binding) while merging company-scoped App ids.
import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  buildTokenSaveRegistration,
  describeTokenSaved,
  GitHubAppSaveError,
  parseGitHubAppFormInput,
  promoteGitHubAppBindingWithReadback,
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
    /validation failed/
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

const HOST_TEXT = 'host said: secret value -----BEGIN PRIVATE KEY----- QUJD';

test('host response text never reaches the error at the secret-write boundary', async () => {
  const stage = (overrides: Record<string, unknown>) =>
    stageValidateAndPromoteGitHubAppBinding({
      companyId: 'company-1',
      form: { appId: 12, installationId: 34, privateKey: PEM },
      createCandidateSecret: async () => ({ id: 'secret-1' }) as never,
      bindCandidate: async () => undefined,
      validateCandidate: async () => ({ login: 'a[bot]' }),
      promoteCandidate: async () => undefined,
      ...overrides
    } as never);

  for (const overrides of [
    { createCandidateSecret: async () => { throw new Error(HOST_TEXT); } },
    { bindCandidate: async () => { throw new Error(HOST_TEXT); } },
    { validateCandidate: async () => { throw new Error(HOST_TEXT); } },
    { promoteCandidate: async () => { throw new Error(HOST_TEXT); } }
  ]) {
    await assert.rejects(stage(overrides), (error: unknown) => {
      assert.ok(error instanceof GitHubAppSaveError);
      assert.ok(!error.message.includes('host said'), error.message);
      assert.ok(!error.message.includes('PRIVATE KEY'), error.message);
      return true;
    });
  }

  await assert.rejects(
    stage({ validateCandidate: async () => { throw new Error('GitHub App installation token request failed. GitHub answered HTTP 401.'); } }),
    /GitHub answered HTTP 401/
  );
});

type SavedConfig = {
  githubAppBindings?: Record<string, { appId: number; installationId: number }>;
  githubAppPrivateKeyRefs?: Record<string, { type: 'secret_ref'; secretId: string }>;
};

function createConfigStore(initial: SavedConfig, mode: 'keeps' | 'drops-key-ref' | 'refuses') {
  let state: SavedConfig = structuredClone(initial);
  const patches: unknown[] = [];
  return {
    patches,
    get state() {
      return state;
    },
    readConfig: async () => structuredClone(state),
    patch: async (patch: Record<string, Record<string, unknown>>) => {
      patches.push(structuredClone(patch));
      if (mode === 'refuses' && patches.length === 1) {
        throw new Error(HOST_TEXT);
      }
      const next = structuredClone(state) as Record<string, Record<string, unknown>>;
      for (const key of ['githubAppBindings', 'githubAppPrivateKeyRefs']) {
        next[key] = { ...(next[key] ?? {}) };
        for (const [companyId, value] of Object.entries(patch[key] ?? {})) {
          if (value === null) delete next[key]![companyId];
          else if (mode === 'drops-key-ref' && key === 'githubAppPrivateKeyRefs' && patches.length === 1) continue;
          else if (key === 'githubAppPrivateKeyRefs') next[key]![companyId] = value as never;
          else next[key]![companyId] = value as never;
        }
      }
      state = next as SavedConfig;
    }
  };
}

const PREVIOUS: SavedConfig = {
  githubAppBindings: { 'company-1': { appId: 1, installationId: 2 } },
  githubAppPrivateKeyRefs: { 'company-1': { type: 'secret_ref', secretId: 'old-secret' } }
};
const PROMOTE = { companyId: 'company-1', appId: 12, installationId: 34, secretId: 'new-secret' };

test('promotion succeeds only after the exact ids and key ref read back', async () => {
  const store = createConfigStore(PREVIOUS, 'keeps');
  await promoteGitHubAppBindingWithReadback({ ...PROMOTE, readConfig: store.readConfig, patch: store.patch as never });
  assert.deepEqual(store.state.githubAppBindings?.['company-1'], { appId: 12, installationId: 34 });
  assert.equal(store.state.githubAppPrivateKeyRefs?.['company-1']?.secretId, 'new-secret');
});

test('a host refusal keeps the previous working App config', async () => {
  const store = createConfigStore(PREVIOUS, 'refuses');
  await assert.rejects(
    promoteGitHubAppBindingWithReadback({ ...PROMOTE, readConfig: store.readConfig, patch: store.patch as never }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubAppSaveError);
      assert.ok(!error.message.includes('host said'));
      return true;
    }
  );
  assert.deepEqual(store.state, PREVIOUS);
});

test('a host that keeps the ids but drops the key ref is rolled back and never reported as saved', async () => {
  const store = createConfigStore(PREVIOUS, 'drops-key-ref');
  await assert.rejects(
    promoteGitHubAppBindingWithReadback({ ...PROMOTE, readConfig: store.readConfig, patch: store.patch as never }),
    /rolled back/
  );
  assert.deepEqual(store.state, PREVIOUS, 'previous binding and key ref restored');

  const first = createConfigStore({}, 'drops-key-ref');
  await assert.rejects(
    promoteGitHubAppBindingWithReadback({ ...PROMOTE, readConfig: first.readConfig, patch: first.patch as never }),
    /rolled back/
  );
  assert.deepEqual(first.state.githubAppBindings, {}, 'a first-time setup leaves no half-saved ids behind');
});

test('saving a token while the App is active keeps the bot identity', () => {
  assert.deepEqual(buildTokenSaveRegistration({ companyId: 'c', secretId: 's', login: 'pat-owner', appAuthActive: true }), {
    companyId: 'c',
    githubTokenRefs: { c: 's' }
  });
  assert.equal(
    buildTokenSaveRegistration({ companyId: 'c', secretId: 's', login: 'pat-owner', appAuthActive: false }).githubTokenLogin,
    'pat-owner'
  );
  assert.match(describeTokenSaved({ login: 'pat-owner', appAuthActive: true }).body, /App authentication stays active/);
  assert.ok(!describeTokenSaved({ login: 'pat-owner', appAuthActive: true }).title.includes('pat-owner'));
});
