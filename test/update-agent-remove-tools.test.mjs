import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tools } from '../dist/index.js';

// Undeclared, clients send the flag as a string and the server rejects it, so tools could never be detached.
test('allowRemoveTools is declared as a boolean on update_agent, the tool that accepts it', () => {
  const props = (name) => tools.find((t) => t.name === name).inputSchema.properties;
  assert.equal(props('update_agent').allowRemoveTools?.type, 'boolean');
  assert.equal(props('create_agent').allowRemoveTools, undefined);
});
