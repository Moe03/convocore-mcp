import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tmpdir } from 'node:os';
import { mergeAgentNodesForUpdate } from '../dist/merge-agent-nodes.js';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { applyExactStringReplace } from '../dist/text-patch.js';

// The template idempotency store lives in the working directory: keep test writes out of the repo.
process.chdir(tmpdir());
const { createMcpServer, tools } = await import('../dist/index.js');

/** Agent create / edit calls against a fake API: nothing may be dropped or overwritten without saying so. */
const node = (over = {}) => ({
  id: '__start__',
  type: 'start',
  name: 'Start',
  description: 'd',
  instructions: 'Old prompt',
  llmConfig: { modelId: 'm1', temperature: 0.2, maxTokens: 500 },
  ...over,
});
let agent;
let requests = [];
let server;
let context;
let client;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });
      let out = { success: true, data: agent };
      if (req.url.startsWith('/v3/agents?')) out = { success: true, data: [agent] };
      else if (req.url.endsWith('/export-template')) {
        out = { agentTemplate: { name: 'x', agentData: { ID: 'a1', whatsappToken: 'EAAFBn6bMaNoBSR2xxxxx' }, variables: [{ defaultValue: 'k' }] } };
      } else if (req.url.endsWith('/tools') && req.method === 'POST') out = { success: true, data: { id: 'tool-9' } };
      else if (req.url.startsWith('/v3/tools/') && req.method === 'GET') {
        out = {
          success: true,
          data: { id: 't1', name: 'n', httpRequest: { enabled: true, url: 'https://a', headers: { A: '1', B: '2' }, bodyTemplate: { x: 1 } } },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  context = createRequestContext({
    workspaceSecret: 's',
    workspaceId: 'w',
    apiRegion: 'eu-gcp',
    baseUrl: `http://127.0.0.1:${server.address().port}/v3`,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '1' });
  await Promise.allSettled([createMcpServer().connect(b), client.connect(a)]);
});

after(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  agent = { ID: 'a1', title: 'Taken', enableNodes: true, nodes: [node()], voiceConfig: { speechGen: { provider: 'elevenlabs', voiceId: 'v1', modelId: 'x' } } };
  requests = [];
});

async function call(name, args) {
  const res = await runWithRequestContext(context, () => client.callTool({ name, arguments: args }));
  return { isError: Boolean(res.isError), text: res.content[0].text };
}
const writes = () => requests.filter((r) => r.method !== 'GET');

describe('unknown parameters', () => {
  const cases = [
    ['update_agent', { agentId: 'a1', proactiveMessage: 'hi' }, /additionalConfig\.proactiveMessage/],
    ['update_agent', { agentId: 'a1', prompt: 'x' }, /use systemPrompt/],
    ['update_agent', { agentId: 'a1', disabled: true }, /dashboard only/],
    ['update_agent', { agentId: 'a1', nodes: [{ id: '__start__', prompt: 'x' }] }, /nodes\.0\.prompt.*use instructions/],
    ['update_agent', { agentId: 'a1', nodes: [{ id: '__start__', llmConfig: { model: 'x' } }] }, /llmConfig\.modelId/],
    ['create_agent', { title: 't', name: 't' }, /use title/],
    ['create_agent_from_template', { title: 't', additionalConfig: { vg_temperature: 1 } }, /update_agent/],
    ['clone_agent', { agentId: 'a1', title: 'B' }, /overrides\.title/],
    ['import_agent', { agentTemplate: {}, agentName: 'n', fromAgentId: 'a' }, /clone_agent/],
    ['update_agent_custom_css', { agentId: 'a1', customCSS: '', css: 'x' }, /"css"/],
    ['create_agent_tool', { agentId: 'a1', tool: { name: 'n', description: 'd', body: {} } }, /tool\.body/],
    ['update_agent_variable', { variableId: 'v', variable: { default: 1 } }, /variable\.default/],
  ];
  for (const [name, args, expected] of cases) {
    it(`${name} rejects ${JSON.stringify(args).slice(0, 60)}`, async () => {
      const res = await call(name, args);
      assert.ok(res.isError, res.text);
      assert.match(res.text.replaceAll('\\"', '"'), expected);
      assert.equal(writes().length, 0);
    });
  }

  it('still accepts mode', async () => {
    const res = await call('update_agent', { agentId: 'a1', title: 'T', mode: 'compact' });
    assert.ok(!res.isError, res.text);
  });
});

describe('update_agent', () => {
  it('modelId sets the start node model and vg_defaultModel, keeping the prompt', async () => {
    await call('update_agent', { agentId: 'a1', modelId: 'm2' });
    const sent = writes()[0].body.agent;
    assert.equal(sent.vg_defaultModel, 'm2');
    assert.deepEqual(sent.nodes[0].llmConfig, { modelId: 'm2', temperature: 0.2, maxTokens: 500 });
    assert.equal(sent.nodes[0].instructions, 'Old prompt');
  });

  it('never writes masked values back and says so', async () => {
    const res = await call('update_agent', {
      agentId: 'a1',
      voiceConfig: { speechGen: { apiKey: 'sk-…(hidden)', voiceId: 'v2' } },
    });
    assert.equal(writes()[0].body.agent.voiceConfig.speechGen.apiKey, undefined);
    assert.match(res.text, /ignoredMaskedFields/);
  });

  it('asks for a voiceId when the TTS provider changes, and drops the old model', async () => {
    const res = await call('update_agent', { agentId: 'a1', voiceConfig: { speechGen: { provider: 'cartesia' } } });
    assert.ok(res.isError);
    assert.equal(writes().length, 0);
    await call('update_agent', { agentId: 'a1', voiceConfig: { speechGen: { provider: 'cartesia', voiceId: 'c1' } } });
    assert.equal(writes()[0].body.agent.voiceConfig.speechGen.modelId, '');
  });

  it('warns when voiceInstructions shadow the edited prompt', async () => {
    agent.nodes = [node({ voiceInstructions: 'Spoken' })];
    const res = await call('update_agent', { agentId: 'a1', systemPrompt: 'New' });
    assert.match(res.text, /voiceWarning/);
  });

  it('patch_agent_prompt can edit voiceInstructions and keeps $ sequences', async () => {
    agent.nodes = [node({ voiceInstructions: 'Say PRICE' })];
    await call('patch_agent_prompt', { agentId: 'a1', target: 'voiceInstructions', old_string: 'PRICE', new_string: "$5 $& $'" });
    assert.equal(writes()[0].body.agent.nodes[0].voiceInstructions, "Say $5 $& $'");
    assert.equal(writes()[0].body.agent.nodes[0].instructions, 'Old prompt');
  });
});

describe('create_agent_from_template', () => {
  const base = { sourceUrl: undefined, appendStandardPromptClauses: false };

  it('does not report success for a title that already exists, also on retry', async () => {
    const args = { ...base, title: 'Taken', systemPrompt: 'p', requestId: `r${Date.now()}` };
    await call('create_agent_from_template', args);
    const res = await call('create_agent_from_template', args);
    assert.ok(res.isError);
    assert.match(res.text, /NOT created.*a1/);
    assert.equal(writes().length, 0);
  });

  it('accepts a partial voiceConfig and saves voicePrompt as voiceInstructions', async () => {
    const res = await call('create_agent_from_template', {
      ...base,
      title: `Fresh ${Date.now()}`,
      systemPrompt: 'p',
      voicePrompt: 'spoken',
      voiceConfig: { speechGen: { voiceId: 'Kore' } },
    });
    assert.ok(!res.isError, res.text);
    const sent = writes()[0].body.agent;
    assert.equal(sent.nodes[0].voiceInstructions, 'spoken');
    assert.equal(sent.voiceConfig.speechGen.provider, 'google-live');
    assert.equal(sent.voiceConfig.speechGen.voiceId, 'Kore');
  });
});

describe('create_agent', () => {
  it('keeps the prompt of a first node that has no id or type', async () => {
    await call('create_agent', { title: 't', nodes: [{ instructions: 'Mine', name: 'Main' }] });
    const sent = writes()[0].body.agent;
    assert.equal(sent.nodes.length, 1);
    assert.equal(sent.nodes[0].instructions, 'Mine');
  });
});

describe('export and import', () => {
  it('masks agent tokens in the export but keeps ordinary variables', async () => {
    const res = await call('export_agent', { agentId: 'a1' });
    assert.ok(!res.text.includes('EAAFBn6b'));
    assert.match(res.text, /"defaultValue":"k"/);
    requests = [];
    const imported = await call('import_agent', { agentTemplate: JSON.parse(res.text), agentName: 'Copy' });
    assert.ok(!imported.isError, imported.text);
    const body = writes()[0].body;
    assert.equal(body.agentTemplate.agentData.ID, 'a1');
    assert.equal(body.agentTemplate.agentData.whatsappToken, undefined);
  });
});

describe('agent tools', () => {
  it('attaches a new tool by sending the whole live node graph', async () => {
    agent.nodes = [node(), node({ id: 'b', type: undefined, name: 'Billing' })];
    await call('create_agent_tool', { agentId: 'a1', tool: { name: 'n', description: 'd', method: 'DELETE' } });
    const patch = requests.find((r) => r.method === 'PATCH').body.agent.nodes;
    assert.deepEqual(patch[0], { ...agent.nodes[0], toolsIds: ['tool-9'] });
    assert.equal(patch.length, 2);
  });

  it('merges httpRequest so headers and bodyTemplate survive; null removes a header', async () => {
    await call('update_agent_tool', { toolId: 't1', tool: { httpRequest: { url: 'https://b', headers: { B: null } } } });
    assert.deepEqual(writes()[0].body.tool.httpRequest, {
      enabled: true,
      url: 'https://b',
      headers: { A: '1' },
      bodyTemplate: { x: 1 },
    });
  });
});

describe('node patches without a matching id', () => {
  const two = [node(), node({ id: 'b', type: undefined, name: 'Billing', instructions: 'Bill' })];

  it('matches by name, never by position', () => {
    const out = mergeAgentNodesForUpdate(two, [{ name: 'Billing', instructions: 'New bill' }]);
    assert.equal(out[0].instructions, 'Old prompt');
    assert.equal(out[1].instructions, 'New bill');
  });

  it('refuses a differently named or anonymous node and lists ids and names', () => {
    for (const patch of [{ name: 'Billing', instructions: 'x' }, { instructions: 'x' }]) {
      const live = patch.name ? [node()] : two;
      assert.throws(() => mergeAgentNodesForUpdate(live, [patch]), /__start__ "Start"/);
    }
  });

  it('edits the only node, and completes a new node the API would reject', () => {
    assert.equal(mergeAgentNodesForUpdate([node()], [{ instructions: 'x' }])[0].instructions, 'x');
    const added = mergeAgentNodesForUpdate([node()], [{ id: 'n', name: 'New', instructions: 'y' }])[1];
    assert.equal(added.description, 'New');
    assert.equal(added.llmConfig.modelId, 'm1');
  });
});

describe('schemas and text patch', () => {
  it('keeps $ literal in exact replacements', () => {
    assert.equal(applyExactStringReplace('a X b', 'X', '$$ $&').updated, 'a $$ $& b');
    assert.equal(applyExactStringReplace('a\r\nX', 'a\nX', '$&').updated, '$&');
  });

  it('publishes fillable vg_kb_llm / topicsConfig and typed tool / variable bodies', () => {
    const props = (name) => tools.find((t) => t.name === name).inputSchema.properties;
    const extra = props('update_agent').additionalConfig.properties;
    assert.ok(extra.vg_kb_llm.properties.modelId);
    assert.ok(extra.topicsConfig.properties.topics);
    assert.ok(extra.vg_kbSearchMode);
    assert.ok(props('create_agent_tool').tool.properties.httpRequest.properties.bodyTemplate);
    assert.ok(props('update_agent_variable').variable.properties.isSecret);
  });
});
