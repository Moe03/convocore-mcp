import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { classifyToolResult } from '../dist/telemetry.js';

process.chdir(tmpdir());
const { createMcpServer } = await import('../dist/index.js');

/**
 * No tool of this server may save an agent whose chat has nowhere to begin ("Start node not found") or begins on an
 * empty prompt. Every node shape an AI has sent or could send goes through every tool that writes nodes.
 */
const P = 'You are the hotel assistant.';
const full = { description: 'd', llmConfig: { modelId: 'm', temperature: 0.2, maxTokens: 500 } };
const SHAPES = {
  'canonical': [{ ...full, id: '__start__', type: 'start', name: 'Start', instructions: P }],
  'start node called "start"': [{ ...full, id: 'start', type: 'start', name: 'Start', instructions: P }],
  'start node with a random id': [{ ...full, id: 'k3Jd9', type: 'start', name: 'Main', instructions: P }],
  'one unmarked node (the 7 broken agents)': [{ ...full, id: 'main', name: 'Main', instructions: P }],
  'unmarked, named Start': [{ ...full, id: 'start-2026-05', name: 'Start', instructions: P }],
  'main node typed "default"': [{ ...full, id: 'main', type: 'default', name: 'Main', instructions: P }],
  'main node typed "llm"': [{ ...full, id: 'main', type: 'llm', name: 'Main', instructions: P }],
  'no id': [{ ...full, name: 'Main', instructions: P }],
  'a note before the main node': [
    { ...full, id: 'n', type: 'note', name: 'Note', instructions: 'todo' },
    { ...full, id: 'main', type: 'default', name: 'Main', instructions: P },
  ],
  'several unmarked nodes that link back': [
    { ...full, id: 'main', name: 'Main', instructions: P, childrenNodes: [{ nodeId: 'b', condition: 'booking' }] },
    { ...full, id: 'b', name: 'Booking', instructions: 'Book.', childrenNodes: [{ nodeId: 'main', condition: 'back' }] },
  ],
  'start node last': [
    { ...full, id: 'b', name: 'Booking', instructions: 'Book.' },
    { ...full, id: 's', type: 'start', name: 'Start', instructions: P, childrenNodes: [{ nodeId: 'b', condition: 'x' }] },
  ],
};

SHAPES['only names and prompts, no model anywhere'] = [
  { type: 'default', name: 'Main', instructions: P },
  { type: 'default', name: 'Spa', instructions: 'Spa.' },
];
SHAPES['model on the main node only'] = [
  { ...full, id: 'main', type: 'default', name: 'Main', instructions: P },
  { id: 'spa', type: 'default', name: 'Spa', instructions: 'Spa.' },
];

let agent;
let requests = [];
let respond;
let server;
let context;
let client;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      const { status = 200, body = { success: true, data: agent } } = respond?.(req) ?? {};
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  context = createRequestContext({
    workspaceSecret: 's', workspaceId: 'w', apiRegion: 'eu-gcp', baseUrl: `http://127.0.0.1:${server.address().port}/v3`,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '1' });
  await Promise.all([createMcpServer().connect(b), client.connect(a)]);
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  requests = [];
  respond = undefined;
  agent = { ID: 'a1', title: 'T', enableNodes: true, nodes: structuredClone(SHAPES.canonical) };
});

async function call(name, args) {
  const res = await runWithRequestContext(context, () => client.callTool({ name, arguments: args }));
  return { isError: Boolean(res.isError), text: res.content[0].text, raw: res };
}
const sentNodes = () => {
  const { body } = requests.findLast((r) => r.method !== 'GET' && (r.body?.agent?.nodes || r.body?.agentTemplate));
  return body.agent?.nodes ?? body.agentTemplate.nodes ?? body.agentTemplate.agentData.nodes;
};

/** What the runtime needs: exactly one __start__, holding the prompt, and no link to a node that is gone. */
function assertAnswers(nodes, prompt = P) {
  const start = nodes.filter((n) => n.id === '__start__');
  assert.equal(start.length, 1, JSON.stringify(nodes));
  assert.equal(start[0].type, 'start');
  assert.equal(start[0].instructions, prompt);
  // What the API requires on every node, else it refuses the save.
  for (const n of nodes) {
    for (const key of ['id', 'name', 'description', 'instructions']) assert.equal(typeof n[key], 'string', `${key} missing on ${JSON.stringify(n)}`);
    assert.ok(n.llmConfig?.modelId, `no model on ${n.name}`);
    assert.equal(typeof n.llmConfig.temperature, 'number');
  }
  const ids = new Set(nodes.map((n) => n.id));
  assert.equal(ids.size, nodes.length, 'two nodes share an id');
  for (const link of nodes.flatMap((n) => n.childrenNodes ?? [])) assert.ok(ids.has(link.nodeId), `dead link to ${link.nodeId}`);
}

describe('an agent saved through the MCP can always answer', () => {
  for (const [shape, nodes] of Object.entries(SHAPES)) {
    it(`create_agent: ${shape}`, async () => {
      const res = await call('create_agent', { title: 't', nodes });
      assert.ok(!res.isError, res.text);
      assertAnswers(sentNodes());
    });
    it(`import_agent: ${shape}`, async () => {
      for (const agentTemplate of [
        { name: 'x', nodes, agentData: { ID: 'a1' } },
        { name: 'x', agentData: { ID: 'a1', nodes } },
        { name: 'x', nodes, agentData: { ID: 'a1', nodes } },
      ]) {
        const res = await call('import_agent', { agentTemplate, agentName: 'n' });
        assert.ok(!res.isError, res.text);
        assertAnswers(sentNodes());
      }
    });
    it(`editing repairs a stored agent: ${shape}`, async () => {
      agent.nodes = structuredClone(nodes);
      await call('update_agent', { agentId: 'a1', systemPrompt: 'New prompt' });
      assertAnswers(sentNodes(), 'New prompt');
      requests = [];
      await call('update_agent', { agentId: 'a1', modelId: 'm2' });
      assertAnswers(sentNodes());
      requests = [];
      await call('patch_agent_prompt', { agentId: 'a1', old_string: 'hotel', new_string: 'spa' });
      assertAnswers(sentNodes(), P.replace('hotel', 'spa'));
    });
  }
  it('create_agent with only a systemPrompt, and with an empty node list', async () => {
    await call('create_agent', { title: 't', systemPrompt: P });
    assertAnswers(sentNodes());
    await call('create_agent', { title: 't', nodes: [], systemPrompt: P });
    assertAnswers(sentNodes());
  });
});

describe('patch_agent_prompt finds text in another prompt', () => {
  const two = () => [...structuredClone(SHAPES.canonical), { ...full, id: 'b', name: 'Booking', instructions: 'Ask for the date.' }];
  it('edits the one other node that has it and says which', async () => {
    agent.nodes = two();
    const res = await call('patch_agent_prompt', { agentId: 'a1', old_string: 'the date', new_string: 'both dates' });
    assert.ok(!res.isError, res.text);
    assert.match(res.text, /Booking/);
    assert.equal(sentNodes()[1].instructions, 'Ask for both dates.');
    assertAnswers(sentNodes());
  });
  it('never guesses: two matches, or an explicit target, change nothing and name the places', async () => {
    agent.nodes = [...two(), { ...full, id: 'c', name: 'Change', instructions: 'Ask for the date.' }];
    const twice = await call('patch_agent_prompt', { agentId: 'a1', old_string: 'the date', new_string: 'x' });
    assert.ok(twice.isError);
    assert.match(twice.text, /Booking.*Change/s);
    const explicit = await call('patch_agent_prompt', { agentId: 'a1', target: 'nodes0', old_string: 'the date', new_string: 'x' });
    assert.ok(explicit.isError);
    assert.equal(requests.filter((r) => r.method !== 'GET').length, 0);
  });
});

describe('avoidable failures seen in telemetry', () => {
  it('a missing action lists the valid ones', async () => {
    for (const tool of ['usage_read', 'workspace_read']) {
      const res = await call(tool, {});
      assert.ok(res.isError);
      assert.match(res.text, /Use one of: \w+, \w+/);
      assert.equal(classifyToolResult(res.raw).errorType, 'input_validation_error');
    }
  });
  it('a page size above the maximum becomes the maximum', async () => {
    const res = await call('search_agents', { search: 'x', limit: 200 });
    assert.ok(!res.isError, res.text);
    assert.match(requests[0].url, /limit=50/);
  });
  it('get_conversation waits for a chat that is still being stored, and a wrong id is still an error', async () => {
    let calls = 0;
    respond = () => (++calls === 1 ? { status: 404, body: { message: 'Conversation not found' } } : { body: { data: { ID: 'c' } } });
    assert.ok(!(await call('get_conversation', { agentId: 'a1', convoId: 'c' })).isError);
    respond = () => ({ status: 404, body: { message: 'Conversation not found' } });
    assert.ok((await call('get_conversation', { agentId: 'a1', convoId: 'no' })).isError);
  });
  it('a refusal by plan is its own category', () => {
    const text = JSON.stringify({ success: false, message: 'API access requires the Business plan or higher.', data: { errorType: 'api_request_error' } });
    assert.equal(classifyToolResult({ isError: true, content: [{ type: 'text', text }] }).errorType, 'plan_required');
  });
});
