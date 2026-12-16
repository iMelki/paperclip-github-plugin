// GitHub App settings: form validation, validate-before-promote staging, and plugin config handling
// that must keep the private key ref (a secret_ref binding) while merging company-scoped App ids.
import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  bindGitHubAppKeyCandidate,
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

  // Only an explicit, anchored worker code is mapped; the rest of any message is never shown.
  await assert.rejects(
    stage({ validateCandidate: async () => { throw new Error('github_app_error:mint_http_401'); } }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubAppSaveError);
      assert.match(error.message, /HTTP 401/);
      return true;
    }
  );
  for (const forged of [
    'GitHub App installation token request failed. GitHub answered HTTP 401. host said: secret -----BEGIN PRIVATE KEY-----',
    'Action failed: github_app_error:mint_http_401 host said: secret',
    'github_app_error:' + 'x'.repeat(80),
    'Unable to resolve the configured GitHub App private key secret. host said: secret'
  ]) {
    await assert.rejects(stage({ validateCandidate: async () => { throw new Error(forged); } }), (error: unknown) => {
      assert.ok(error instanceof GitHubAppSaveError);
      assert.ok(!error.message.includes('host said') && !error.message.includes('secret') && !error.message.includes('PRIVATE KEY'), error.message);
      assert.match(error.message, /validation failed/);
      return true;
    });
  }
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
      assert.equal(error.code, 'not_saved_verified', 'kept is claimed only because a readback shows it');
      return true;
    }
  );
  assert.deepEqual(store.state, PREVIOUS);
});

test('a host that keeps the ids but drops the key ref is rolled back and never reported as saved', async () => {
  const store = createConfigStore(PREVIOUS, 'drops-key-ref');
  await assert.rejects(
    promoteGitHubAppBindingWithReadback({ ...PROMOTE, readConfig: store.readConfig, patch: store.patch as never }),
    /readback shows the previous settings were restored/
  );
  assert.deepEqual(store.state, PREVIOUS, 'previous binding and key ref restored');

  const first = createConfigStore({}, 'drops-key-ref');
  await assert.rejects(
    promoteGitHubAppBindingWithReadback({ ...PROMOTE, readConfig: first.readConfig, patch: first.patch as never }),
    /readback shows the previous settings were restored/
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

function scriptedHost(initial: SavedConfig) {
  const log: string[] = [];
  let state: SavedConfig = structuredClone(initial);
  return {
    log,
    get state() { return state; },
    set state(value: SavedConfig) { state = value; },
    reads: 0,
    failReadsFrom: Infinity,
    patchBehavior: (patch: Record<string, Record<string, unknown>>, call: number): 'apply' | 'throw' | 'apply-then-throw' | 'ignore' => 'apply',
    makeDeps() {
      const self = this;
      let patchCalls = 0;
      return {
        readConfig: async () => {
          self.reads += 1;
          if (self.reads >= self.failReadsFrom) throw new Error(HOST_TEXT);
          return structuredClone(state);
        },
        patch: async (patch: Record<string, Record<string, unknown>>) => {
          patchCalls += 1;
          log.push(`patch${patchCalls}`);
          const behavior = self.patchBehavior(patch, patchCalls);
          if (behavior === 'throw') throw new Error(HOST_TEXT);
          if (behavior !== 'ignore') {
            const next = structuredClone(state) as Record<string, Record<string, unknown>>;
            for (const key of ['githubAppBindings', 'githubAppPrivateKeyRefs']) {
              next[key] = { ...(next[key] ?? {}) };
              for (const [companyId, value] of Object.entries(patch[key] ?? {})) {
                if (value === null) delete next[key]![companyId];
                else next[key]![companyId] = value as never;
              }
            }
            state = next as SavedConfig;
          }
          if (behavior === 'apply-then-throw') throw new Error(HOST_TEXT);
        }
      };
    }
  };
}

const NEWER: SavedConfig = {
  githubAppBindings: { 'company-1': { appId: 99, installationId: 100 } },
  githubAppPrivateKeyRefs: { 'company-1': { type: 'secret_ref', secretId: 'newer-secret' } }
};

test('a failed restore is reported as unverified, never as rolled back', async () => {
  const host = scriptedHost(PREVIOUS);
  host.patchBehavior = (_patch, call) => (call === 1 ? 'apply-then-throw' : 'throw');
  // Make the written state partial so a restore is attempted: previous binding kept, key ref replaced by ours.
  const deps = host.makeDeps();
  const originalPatch = deps.patch;
  deps.patch = async (patch) => {
    try { await originalPatch(patch); } catch (error) {
      if (host.log.length === 1) {
        host.state = { githubAppBindings: PREVIOUS.githubAppBindings, githubAppPrivateKeyRefs: { 'company-1': { type: 'secret_ref', secretId: PROMOTE.secretId } } };
      }
      throw error;
    }
  };
  await assert.rejects(promoteGitHubAppBindingWithReadback({ ...PROMOTE, ...(deps as object) } as never), (error: unknown) => {
    assert.ok(error instanceof GitHubAppSaveError);
    assert.equal(error.code, 'unverified');
    assert.ok(!/rolled back|restored|kept|unchanged/.test(error.message), error.message);
    return true;
  });
  assert.deepEqual(host.log, ['patch1', 'patch2'], 'a restore was attempted and failed');
});

test('a write that errors but committed exactly what was wanted is confirmed by readback', async () => {
  const host = scriptedHost(PREVIOUS);
  host.patchBehavior = () => 'apply-then-throw';
  await promoteGitHubAppBindingWithReadback({ ...PROMOTE, ...(host.makeDeps() as object) } as never);
  assert.equal(host.state.githubAppPrivateKeyRefs?.['company-1']?.secretId, 'new-secret');
});

test('a write error never claims the old settings were kept when the readback cannot confirm it', async () => {
  const host = scriptedHost(PREVIOUS);
  host.patchBehavior = () => 'throw';
  host.failReadsFrom = 2;
  await assert.rejects(promoteGitHubAppBindingWithReadback({ ...PROMOTE, ...(host.makeDeps() as object) } as never), (error: unknown) => {
    assert.ok(error instanceof GitHubAppSaveError);
    assert.equal(error.code, 'unverified');
    assert.ok(!/kept|unchanged|restored/.test(error.message), error.message);
    return true;
  });
});

test('a newer settings update is never overwritten by the stale snapshot', async () => {
  const host = scriptedHost(PREVIOUS);
  host.patchBehavior = (_patch, call) => {
    if (call === 1) {
      host.state = structuredClone(NEWER);
      return 'ignore';
    }
    return 'apply';
  };
  await assert.rejects(promoteGitHubAppBindingWithReadback({ ...PROMOTE, ...(host.makeDeps() as object) } as never), (error: unknown) => {
    assert.ok(error instanceof GitHubAppSaveError);
    assert.equal(error.code, 'unverified');
    return true;
  });
  assert.deepEqual(host.log, ['patch1'], 'no restore write was made');
  assert.deepEqual(host.state, NEWER, 'the newer update is untouched');
});

test('binding the candidate key never allows the secret-ref-stripping retry', async () => {
  const seen: Array<{ patch: unknown; options: unknown }> = [];
  await bindGitHubAppKeyCandidate({
    companyId: 'company-1',
    secretId: 'candidate-secret',
    patch: async (patch, options) => {
      seen.push({ patch, options });
    }
  });
  assert.deepEqual(seen, [
    {
      patch: { githubAppPrivateKeyCandidateRefs: { 'company-1': { type: 'secret_ref', secretId: 'candidate-secret' } } },
      options: { allowSecretRefStripFallback: false }
    }
  ]);
});

test('a write error followed by a readback that shows neither old nor new settings is unverified, not kept', async () => {
  const host = scriptedHost(PREVIOUS);
  host.patchBehavior = () => {
    host.state = structuredClone(NEWER);
    return 'throw';
  };
  await assert.rejects(promoteGitHubAppBindingWithReadback({ ...PROMOTE, ...(host.makeDeps() as object) } as never), (error: unknown) => {
    assert.ok(error instanceof GitHubAppSaveError);
    assert.equal(error.code, 'unverified');
    assert.ok(!/unchanged|kept/.test(error.message));
    return true;
  });
});
