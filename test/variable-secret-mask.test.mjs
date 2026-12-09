import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskEnvVariableValues } from '../dist/tools/agent-variables.js';

test('secret and env variable values are masked, others are kept', () => {
  const out = maskEnvVariableValues({
    data: [
      { key: 'caryaati_api_key', isEnv: true, defaultValue: 'k'.repeat(64) },
      { key: 'partner_token', isSecret: true, defaultValue: 'tok_1234567890' },
      { key: 'limit', defaultValue: 3 },
      { key: 'opt_out', isEnv: false, isSecret: false, defaultValue: 'visible' },
    ],
  });
  const [env, secret, plain, optOut] = out.data;
  assert.match(env.defaultValue, /hidden/);
  assert.match(secret.defaultValue, /hidden/);
  assert.equal(plain.defaultValue, 3);
  assert.equal(optOut.defaultValue, 'visible');
  assert.ok(!JSON.stringify(out).includes('tok_1234567890'));
  assert.ok(!JSON.stringify(out).includes('k'.repeat(64)));
});
