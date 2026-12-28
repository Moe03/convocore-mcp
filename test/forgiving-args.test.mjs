import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coerceArgs } from '../dist/coerce-args.js';
import { ConvocoreApiRequestError } from '../dist/convocore-client.js';
import { exportConversationOrEmpty } from '../dist/export-conversation.js';
import { compactConversationsListResult } from '../dist/list-compact.js';
import { tools } from '../dist/index.js';
import { createGuideModule } from '../dist/tools/guide.js';
import { withRequestFailure } from '../dist/tools/testing.js';

const schemaOf = (name) => tools.find((t) => t.name === name).inputSchema;

test('text that can only mean one value is brought to the advertised type', () => {
  assert.equal(coerceArgs({ agentId: 'a', allowRemoveTools: 'true' }, schemaOf('update_agent')).allowRemoveTools, true);
  assert.equal(coerceArgs({ agentId: 'a', allowRemoveTools: 'false' }, schemaOf('update_agent')).allowRemoveTools, false);
  assert.equal(coerceArgs({ agentId: 'a', limit: '20' }, schemaOf('list_conversations')).limit, 20);
  assert.deepEqual(coerceArgs({ nodes: '[{"id":"__start__"}]' }, schemaOf('update_agent')).nodes, [{ id: '__start__' }]);
});

test('text parameters and unclear values stay as they were sent', () => {
  const sent = { agentId: '12345', title: 'true', systemPrompt: '["a"]', allowRemoveTools: 'yes', nodes: 'not json' };
  assert.deepEqual(coerceArgs(sent, schemaOf('update_agent')), sent);
  assert.deepEqual(coerceArgs({ n: '1e5', i: '1.5', big: '12345678901234567890' }, {
    type: 'object', properties: { n: { type: 'number' }, i: { type: 'integer' }, big: { type: 'number' } },
  }), { n: '1e5', i: '1.5', big: '12345678901234567890' });
  assert.equal(coerceArgs(undefined, schemaOf('get_guide')), undefined);
});

const guide = async (args) => JSON.parse((await createGuideModule().handlers.get_guide(args)).content[0].text);

test('get_guide without a topic, or with an unknown one, lists the topics', async () => {
  for (const args of [undefined, {}, { topic: 'nope' }]) {
    const out = await guide(args);
    assert.equal(out.success, true);
    assert.ok(out.topics.website_agent.length > 10);
    assert.equal(out.guide, undefined);
  }
  assert.equal((await guide({ topic: 'Website agent' })).topic, 'website_agent');
});

const notFound = () => new ConvocoreApiRequestError({ message: 'Conversation not found in PG mirror', endpoint: '/x', method: 'GET', status: 404 });

test('exporting a chat without visitor messages is an empty export; a wrong id stays an error', async () => {
  const exportConversation = async () => { throw notFound(); };
  const empty = await exportConversationOrEmpty({ exportConversation, getConversation: async () => ({ success: true, data: { ID: 'c' } }) }, { agentId: 'a', convoId: 'c' });
  assert.equal(empty.success, true);
  assert.deepEqual(empty.data.turns, []);
  await assert.rejects(exportConversationOrEmpty({ exportConversation, getConversation: async () => { throw notFound(); } }, { agentId: 'a', convoId: 'x' }), /not found/);
  const denied = async () => { throw new ConvocoreApiRequestError({ message: 'plan', endpoint: '/x', method: 'GET', status: 403 }); };
  await assert.rejects(exportConversationOrEmpty({ exportConversation: denied, getConversation: async () => ({ data: {} }) }, { agentId: 'a', convoId: 'x' }), /plan/);
});

test('a failed tool request says why', () => {
  assert.match(withRequestFailure({ success: false, response: { statusCode: 401 } }).message, /HTTP 401/);
  assert.match(withRequestFailure({ success: false, response: {} }).message, /no answer/);
  assert.equal(withRequestFailure({ success: false, message: 'own' }).message, 'own');
  const ok = { success: true, response: { statusCode: 200 } };
  assert.equal(withRequestFailure(ok), ok);
});

test('list_conversations points to the tool that has the messages', () => {
  assert.match(JSON.stringify(compactConversationsListResult({ success: true, data: [{ ID: 'c', ts: 1 }] })), /Messages: export_conversation/);
});
