import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { createMcpServer } from '../dist/index.js';

/**
 * One hosted process serves every customer, and the MCP does not know a key's workspace id:
 * it must never guess one from an agent, or carry one over from the previous caller.
 */
let requests = [];
let phone = { id: 'PN1', sid: 'PN1', phoneNumber: '+15550000000' };
let server;
let client;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null, key: req.headers.authorization });
      let out = { success: true, data: [] };
      if (req.url.startsWith('/v3/agents/search')) out = { agents: [], total: 0 };
      else if (req.url.endsWith('/phone')) out = { twilioNumber: phone };
      else if (req.url.endsWith('/crawler/jobs')) out = { success: true, message: 'queued' };
      else if (req.url.startsWith('/v3/utils/twilio/')) out = { success: true, isGood: true };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '1' });
  await Promise.allSettled([createMcpServer().connect(b), client.connect(a)]);
});

after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  requests = [];
  phone = { id: 'PN1', sid: 'PN1', phoneNumber: '+15550000000' };
});

const contextFor = (workspaceSecret, workspaceId) =>
  createRequestContext({
    workspaceSecret,
    workspaceId,
    apiRegion: 'eu-gcp',
    baseUrl: `http://127.0.0.1:${server.address().port}/v3`,
  });

async function call(context, name, args) {
  const res = await runWithRequestContext(context, () => client.callTool({ name, arguments: args }));
  return { isError: Boolean(res.isError), text: res.content[0].text };
}

describe('workspace id', () => {
  it('searches and scrapes for an empty workspace without looking for an agent', async () => {
    const empty = contextFor('new-customer');
    const search = await call(empty, 'search_agents', { search: 'x' });
    assert.equal(search.isError, false, search.text);
    await call(empty, 'scrape_url', { url: 'https://example.com', mode: 'scrape' });
    assert.ok(!requests.some((r) => r.url.startsWith('/v3/agents?')), 'listed agents to guess the workspace');
    assert.ok(!requests.find((r) => r.url.startsWith('/v3/agents/search')).url.includes('workspaceId'));
    assert.ok(requests.some((r) => r.url === '/v3/workspaces/me/crawler/jobs'));
  });

  it('never carries one customer\'s workspace id to the next', async () => {
    await call(contextFor('a', 'workspace-a'), 'scrape_url', { url: 'https://example.com', mode: 'scrape' });
    requests = [];
    await call(contextFor('b'), 'scrape_url', { url: 'https://example.com', mode: 'scrape' });
    assert.ok(requests.length > 0);
    assert.ok(!requests.some((r) => r.url.includes('workspace-a')));
  });
});

describe('twilio numbers', () => {
  it('check_twilio_number looks the SID up from the agent and sends what the API requires', async () => {
    const res = await call(contextFor('s'), 'check_twilio_number', { agentId: 'a1' });
    assert.equal(res.isError, false, res.text);
    const sent = requests.find((r) => r.url === '/v3/utils/twilio/check-number');
    assert.deepEqual(sent.body, { workspaceId: 'me', phoneNumberSid: 'PN1' });
  });

  it('says so when the agent has no number', async () => {
    phone = null;
    const res = await call(contextFor('s'), 'check_twilio_number', { agentId: 'a1' });
    assert.equal(res.isError, true);
    assert.match(res.text, /has no Twilio number/);
  });

  it('release_twilio_number releases nothing without confirm', async () => {
    const context = contextFor('s');
    const refused = await call(context, 'release_twilio_number', { phoneNumberSid: 'PN9' });
    assert.equal(refused.isError, true);
    assert.equal(requests.length, 0);
    await call(context, 'release_twilio_number', { phoneNumberSid: 'PN9', confirm: true });
    assert.equal(requests.at(-1).body.phoneNumberSid, 'PN9');
  });

  it('rejects the old free-form payload with the real parameter names', async () => {
    const res = await call(contextFor('s'), 'sync_sms_twilio_number', { payload: { phoneNumber: '+1' } });
    assert.equal(res.isError, true);
    assert.match(res.text, /twilioNumberId/);
    assert.equal(requests.length, 0);
  });
});
