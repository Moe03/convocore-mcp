import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocketServer } from 'ws';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';

process.chdir(tmpdir());
const { createMcpServer, tools } = await import('../dist/index.js');

/** Findings of the directory reviewer test, against a fake API and a fake /interact socket. */
const SECRETS = ['whsec_live_123456789012', 'Bearer abc.def.ghi', 'env-value-123456', 'crawl-token-999', 'other-workspace', 'other-agent'];
const template = () => ({
  name: 'x',
  workspaceId: 'w',
  agentData: { ID: 'a1', title: 'T' },
  tools: [
    {
      id: 't1', userId: 'w', agentId: 'a1', name: 'book', serverUrlSecret: SECRETS[0],
      httpRequest: { enabled: true, url: 'https://a', headers: { Authorization: SECRETS[1], Accept: 'json', 'X-Api-Key': '{{var:v1}}' } },
    },
    { id: 'web-search', userId: SECRETS[4], agentId: SECRETS[5], name: 'web-search' },
  ],
  variables: [
    { id: 'v1', key: 'api', isEnv: true, defaultValue: SECRETS[2] },
    { id: 'v2', key: 'city', defaultValue: 'Cairo' },
  ],
});
const REPLY = 'We open at 7.';
const TURNS = [
  { from: 'human', messages: [{ type: 'text', item: { payload: { message: 'hours?' } } }] },
  {
    from: 'bot',
    messages: [
      { type: 'debug:success', item: { payload: { message: 'KB searched' } } },
      { type: 'text', item: { type: 'text', payload: { message: REPLY } } },
    ],
  },
];

let requests = [];
let http;
let client;
let context;

before(async () => {
  http = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      let status = 200;
      let out = { success: true, data: {} };
      if (req.url.endsWith('/export-template')) out = { agentTemplate: template() };
      else if (req.url.endsWith('/clone')) out = { success: true, agent: { ID: 'c1' }, tools: template().tools };
      else if (req.url.endsWith('/import-template')) out = { agentCreated: { ID: 'n1' } };
      else if (/\/tools\/t1$/.test(req.url)) out = { success: true, data: template().tools[0] };
      else if (req.url.includes('/voices/providers')) out = { providers: [{ provider: 'elevenlabs' }, { provider: 'playht' }, { provider: 'azure' }] };
      else if (/\/voices\/(playht|azure|elevenlabs)/.test(req.url)) { status = 500; out = { message: 'getaddrinfo ENOTFOUND api.play.ht' }; }
      else if (req.url.includes('crawler')) {
        out = { success: true, data: { id: 'j1', done: true, crawlerWebhookUrl: `https://hook/?token=${SECRETS[3]}` } };
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  const wss = new WebSocketServer({ server: http, path: '/interact' });
  wss.on('connection', (ws) =>
    ws.on('message', (data) => {
      const { agentId } = JSON.parse(data.toString());
      if (agentId === 'missing') {
        ws.send(JSON.stringify({ type: 'chunk', chunk: 'Workspace not found.' }));
        return ws.close();
      }
      ws.send(JSON.stringify({ type: 'metadata', metadata: { turns: TURNS, llmUsed: 'm' } }));
      ws.close(1000, 'turn_complete');
    })
  );
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  context = createRequestContext({
    workspaceSecret: 's',
    workspaceId: 'w',
    apiRegion: 'eu-gcp',
    baseUrl: `http://127.0.0.1:${http.address().port}/v3`,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '1' });
  await runWithRequestContext(context, () => Promise.all([createMcpServer({ hosted: true }).connect(b), client.connect(a)]));
});

after(async () => {
  await client.close();
  http.closeAllConnections();
  await new Promise((r) => http.close(r));
});

async function call(name, args) {
  requests = [];
  const result = await runWithRequestContext(context, () => client.callTool({ name, arguments: args }));
  const text = result.content[0].text;
  return { isError: result.isError === true, text, json: JSON.parse(text) };
}
const assertNoSecrets = (text) => {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaks ${secret}`);
};

describe('chatting with an agent', () => {
  it('returns the reply from the final turns when nothing was streamed, and the turns only once', async () => {
    const res = await call('interact_with_agent', { agentId: 'a1', convoId: 'c', prompt: 'hours?' });
    assert.equal(res.isError, false);
    assert.equal(res.json.assistantText, REPLY);
    assert.equal(res.json.turns.length, 2);
    assert.deepEqual(res.json.metadata, { llmUsed: 'm' });
    const tested = await call('test_agent_tool', { agentId: 'a1', toolId: 't1', toolName: 'book' });
    assert.equal(tested.json.interact.assistantText, REPLY);
  });

  it('reports an unknown agent as an error', async () => {
    for (const [name, args] of [
      ['interact_with_agent', { agentId: 'missing', convoId: 'c', prompt: 'hi' }],
      ['test_agent_tool', { agentId: 'missing', toolId: 't1', toolName: 'book' }],
    ]) {
      const res = await call(name, args);
      assert.equal(res.isError, true, name);
      assert.match(res.text, /Agent not found/);
    }
  });
});

describe('secrets in answers', () => {
  it('masks them in exports, clones, tools and scrapes', async () => {
    const exported = await call('export_agent', { agentId: 'a1' });
    assertNoSecrets(exported.text);
    assert.match(exported.text, /Cairo/);
    assert.match(exported.text, /\{\{var:v1\}\}/);
    assertNoSecrets((await call('clone_agent', { agentId: 'a1' })).text);
    assertNoSecrets((await call('get_agent_tool', { toolId: 't1' })).text);
    assertNoSecrets((await call('scrape_url', { url: 'https://example.com', mode: 'scrape' })).text);
  });

  it('import_agent of a masked export never saves the mask and says which values are missing', async () => {
    const exported = await call('export_agent', { agentId: 'a1' });
    const res = await call('import_agent', { agentTemplate: exported.json, agentName: 'Copy' });
    assert.equal(res.isError, false, res.text);
    const sent = requests.find((r) => r.url.endsWith('/import-template')).body.agentTemplate;
    assert.ok(!JSON.stringify(sent).includes('hidden'));
    assert.equal(sent.tools[0].serverUrlSecret, undefined);
    assert.equal(sent.variables[0].defaultValue, undefined);
    assert.equal(sent.variables[1].defaultValue, 'Cairo');
    assert.ok(res.json.ignoredMaskedFields.includes('tools[0].serverUrlSecret'));
    assert.ok(res.json.ignoredMaskedFields.includes('variables[0].defaultValue'));
    assert.match(res.json.maskedNote, /need the real values/);
  });
});

describe('voice providers', () => {
  it('does not offer PlayHT and Azure, and answers clearly when they are asked for', async () => {
    const list = await call('list_voice_providers', {});
    assert.deepEqual(list.json.providers.map((p) => p.provider), ['elevenlabs']);
    for (const provider of ['playht', 'azure']) {
      const res = await call('list_provider_voices', { provider });
      assert.equal(res.isError, false);
      assert.equal(res.json.available, false);
      assert.match(res.json.message, /not available/);
    }
    assert.equal((await call('list_provider_voices', { provider: 'elevenlabs' })).isError, true);
  });
});

describe('listed descriptions', () => {
  it('describe tools instead of giving orders, and only name tools the hosted server has', async () => {
    const { tools: listed } = await client.listTools();
    const hidden = tools.map((t) => t.name).filter((n) => !listed.some((t) => t.name === n));
    assert.ok(hidden.includes('get_pricing_info'));
    for (const tool of listed) {
      const text = JSON.stringify(tool);
      assert.ok(!/MUST CALL|ALWAYS CALL|CALL THIS FIRST|do not web-?fetch/i.test(text), `${tool.name} gives orders`);
      assert.ok(!text.includes('Permanent/billed'), tool.name);
      for (const name of hidden) assert.ok(!text.includes(name), `${tool.name} mentions ${name}`);
    }
  });
});
