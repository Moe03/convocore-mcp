import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { agentToolsModule } from '../dist/tools/agent-tools.js';
import { getActiveClient } from '../dist/request-context.js';

/** Fake Convocore API that records every request update_agent_tool sends. */
const requests = [];
let server;
let store;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  store = createRequestContext({
    workspaceSecret: 'test-secret',
    apiRegion: 'eu-gcp',
    baseUrl: `http://127.0.0.1:${server.address().port}/v3`,
  });
});

after(() => new Promise((resolve) => server.close(resolve)));

async function call(args) {
  requests.length = 0;
  await runWithRequestContext(store, () => agentToolsModule.handlers.update_agent_tool(args));
  return requests[0];
}

describe('update_agent_tool', () => {
  it('sends the handoff alert numbers and agentId for the built-in human-handoff tool', async () => {
    const req = await call({
      toolId: 'human-handoff',
      agentId: 'agent-1',
      tool: { notifyWhatsappNumbers: ['+971 50 000 0000'], includeWorkspaceEmails: true },
    });
    assert.equal(req.method, 'PATCH');
    assert.equal(req.url, '/v3/tools/human-handoff');
    assert.deepEqual(req.body, {
      agentId: 'agent-1',
      tool: { notifyWhatsappNumbers: ['+971 50 000 0000'], includeWorkspaceEmails: true },
    });
  });

  it('keeps the old body for a custom tool without agentId', async () => {
    const req = await call({ toolId: 'tool-1', tool: { description: 'New' } });
    assert.equal(req.url, '/v3/tools/tool-1');
    assert.deepEqual(req.body, { tool: { description: 'New' } });
  });
});

describe('conversation export flatten', () => {
  it('adds flatten=true only when asked', async () => {
    requests.length = 0;
    await runWithRequestContext(store, async () => {
      await getActiveClient().exportConversation('agent-1', 'convo-1', 'json', true);
      await getActiveClient().exportConversation('agent-1', 'convo-1');
      await getActiveClient().exportAllConversations('agent-1', 'json', { flatten: true });
      await getActiveClient().exportAllConversations('agent-1', 'json', { convoIds: ['a', 'b'] });
    });
    assert.equal(requests[0].url, '/v3/agents/agent-1/convos/convo-1/export?format=json&flatten=true');
    assert.equal(requests[1].url, '/v3/agents/agent-1/convos/convo-1/export?format=json');
    assert.equal(requests[2].url, '/v3/agents/agent-1/convos/export?format=json&flatten=true');
    assert.equal(requests[3].url, '/v3/agents/agent-1/convos/export?format=json&convoIds=a%2Cb');
  });
});
