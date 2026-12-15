import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelHost } from './model-host.js';
import {
  MODEL_OVERRIDES_ENV,
  modelOverrideKeys,
  overrideModelId,
  parseModelOverrides,
  sastModelKey,
  unmatchedOverridePatterns,
} from './model-overrides.js';
import { type ModelSelection, resolveModelSpec } from './models.js';

const SONNET = 'us.anthropic.claude-sonnet-5-5';

// === parseModelOverrides ===

test('an unset or blank setting has no overrides', () => {
  assert.deepEqual(parseModelOverrides(undefined), []);
  assert.deepEqual(parseModelOverrides('  '), []);
});

test('entries are comma-separated key=model pairs, trimmed', () => {
  assert.deepEqual(parseModelOverrides(` validate-authentication = ${SONNET} , sast:review=${SONNET},`), [
    { pattern: 'validate-authentication', modelId: SONNET },
    { pattern: 'sast:review', modelId: SONNET },
  ]);
});

test('a Bedrock model id keeps its own colons', () => {
  assert.deepEqual(parseModelOverrides('report=us.anthropic.claude-opus-4-5-20251101-v1:0'), [
    { pattern: 'report', modelId: 'us.anthropic.claude-opus-4-5-20251101-v1:0' },
  ]);
});

test('an entry without a model is rejected and names the setting', () => {
  assert.throws(() => parseModelOverrides('validate-authentication'), new RegExp(MODEL_OVERRIDES_ENV));
  assert.throws(() => parseModelOverrides('validate-authentication='), new RegExp(MODEL_OVERRIDES_ENV));
  assert.throws(() => parseModelOverrides(`=${SONNET}`), new RegExp(MODEL_OVERRIDES_ENV));
});

test('a provider prefix on the model is rejected, since overrides share the scan provider', () => {
  assert.throws(() => parseModelOverrides(`report=amazon-bedrock:${SONNET}`), /provider/);
});

test('a key listed twice is rejected', () => {
  assert.throws(() => parseModelOverrides(`report=${SONNET},report=other`), /more than once/);
});

test('a key with characters outside agent and stage names is rejected', () => {
  assert.throws(() => parseModelOverrides(`Report!=${SONNET}`), new RegExp(MODEL_OVERRIDES_ENV));
});

// === overrideModelId ===

test('an exact key picks its model', () => {
  const overrides = parseModelOverrides(`validate-authentication=${SONNET}`);
  assert.equal(overrideModelId('validate-authentication', overrides), SONNET);
  assert.equal(overrideModelId('recon', overrides), undefined);
});

test('a wildcard matches every name it covers and nothing else', () => {
  const overrides = parseModelOverrides(`*-exploit=${SONNET}`);
  assert.equal(overrideModelId('injection-exploit', overrides), SONNET);
  assert.equal(overrideModelId('miscellaneous-exploit', overrides), SONNET);
  assert.equal(overrideModelId('injection-vuln', overrides), undefined);
});

test('the first matching entry wins', () => {
  const overrides = parseModelOverrides(`authz-exploit=first,*-exploit=second`);
  assert.equal(overrideModelId('authz-exploit', overrides), 'first');
  assert.equal(overrideModelId('xss-exploit', overrides), 'second');
});

test('a call with no key never takes an override', () => {
  assert.equal(overrideModelId(undefined, parseModelOverrides(`*=${SONNET}`)), undefined);
});

// === keys and validation ===

test('known keys cover pentest agents, the login check, and Agentic SAST stages', () => {
  const keys = modelOverrideKeys();
  for (const key of ['validate-authentication', 'pre-recon', 'authz-exploit', 'report', 'sast:review', 'sast:critic']) {
    assert.ok(keys.includes(key), key);
  }
  assert.equal(sastModelKey('confirm'), 'sast:confirm');
});

test('a pattern that matches no known key is reported', () => {
  const overrides = parseModelOverrides(
    `valdate-authentication=${SONNET},*-exploit=${SONNET},sast:review=${SONNET},sast:*=${SONNET}`,
  );
  assert.deepEqual(unmatchedOverridePatterns(overrides, modelOverrideKeys()), ['valdate-authentication']);
});

// === model host ===

function fakeSelection(modelId: string): ModelSelection {
  return { modelId, providerId: 'amazon-bedrock' } as unknown as ModelSelection;
}

test('the model host resolves and caches each key separately', async () => {
  const calls: (string | undefined)[] = [];
  const host = createModelHost(async (key) => {
    calls.push(key);
    return fakeSelection(key === 'sast:review' ? SONNET : 'default');
  });

  assert.equal((await host.resolve('small')).modelId, 'default');
  assert.equal((await host.resolve('large', 'sast:review')).modelId, SONNET);
  assert.equal((await host.resolve('medium')).modelId, 'default');
  assert.equal((await host.resolve('large', 'sast:review')).modelId, SONNET);
  assert.deepEqual(calls, [undefined, 'sast:review']);
});

test('a failed resolution is not cached', async () => {
  let attempts = 0;
  const host = createModelHost(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('transient');
    return fakeSelection('default');
  });

  await assert.rejects(host.resolve('small'), /transient/);
  assert.equal((await host.resolve('small')).modelId, 'default');
});

// === resolveModelSpec ===

test('resolveModelSpec swaps only the model id, and only for a matching key', () => {
  const saved = { model: process.env.SHANNON_AI_MODEL, overrides: process.env[MODEL_OVERRIDES_ENV] };
  process.env.SHANNON_AI_MODEL = 'amazon-bedrock:us.zai.glm-5.3';
  process.env[MODEL_OVERRIDES_ENV] = `validate-authentication=${SONNET},sast:review=${SONNET}`;
  try {
    assert.deepEqual(resolveModelSpec('validate-authentication'), { providerId: 'amazon-bedrock', modelId: SONNET });
    assert.deepEqual(resolveModelSpec('sast:review'), { providerId: 'amazon-bedrock', modelId: SONNET });
    assert.deepEqual(resolveModelSpec('recon'), { providerId: 'amazon-bedrock', modelId: 'us.zai.glm-5.3' });
    assert.deepEqual(resolveModelSpec(), { providerId: 'amazon-bedrock', modelId: 'us.zai.glm-5.3' });
  } finally {
    for (const [name, value] of [
      ['SHANNON_AI_MODEL', saved.model],
      [MODEL_OVERRIDES_ENV, saved.overrides],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
