import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { followUpsModule } from '../dist/tools/follow-ups.js';

const requests = [];
let server;
let store;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  store = createRequestContext({ workspaceSecret: 'test-secret', apiRegion: 'eu-gcp', baseUrl: `http://127.0.0.1:${server.address().port}/v3` });
});
after(() => new Promise((r) => server.close(r)));

async function call(name, args) {
  requests.length = 0;
  const result = await runWithRequestContext(store, () => followUpsModule.handlers[name](args));
  return JSON.parse(result.content[0].text);
}

describe('automatic follow-up tools', () => {
  it('get and activity read the routes', async () => {
    await call('get_follow_ups', { agentId: 'a 1' });
    assert.deepEqual([requests[0].method, requests[0].url], ['GET', '/v3/agents/a%201/follow-ups']);
    await call('list_follow_up_activity', { agentId: 'a1' });
    assert.deepEqual([requests[0].method, requests[0].url], ['GET', '/v3/agents/a1/follow-ups/activity']);
  });

  it('update wraps the settings in followUps', async () => {
    await call('update_follow_ups', { agentId: 'a1', settings: { enabled: false, steps: [{ delayMinutes: 60 }] } });
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].url, '/v3/agents/a1/follow-ups');
    assert.deepEqual(requests[0].body, { followUps: { enabled: false, steps: [{ delayMinutes: 60 }] } });
  });

  it('update refuses steps past the 24h rule, more than 3 steps and unknown keys', async () => {
    for (const settings of [
      { steps: [{ delayMinutes: 1440 }] },
      { steps: [{ delayMinutes: 10 }, { delayMinutes: 20 }, { delayMinutes: 30 }, { delayMinutes: 40 }] },
      { enabledAt: 1 },
      { channels: ['sms'] },
    ]) {
      requests.length = 0;
      const res = await runWithRequestContext(store, () => followUpsModule.handlers.update_follow_ups({ agentId: 'a1', settings }));
      assert.equal(res.isError, true);
      assert.equal(requests.length, 0);
    }
  });

  it('preview posts the chat and step, cancel deletes the pending one', async () => {
    await call('preview_follow_up', { agentId: 'a1', convoId: 'c/1', stepIndex: 1 });
    assert.deepEqual(requests[0].body, { convoId: 'c/1', stepIndex: 1 });
    assert.equal(requests[0].url, '/v3/agents/a1/follow-ups/preview');
    await call('cancel_follow_up', { agentId: 'a1', convoId: 'c/1' });
    assert.deepEqual([requests[0].method, requests[0].url], ['DELETE', '/v3/agents/a1/follow-ups/pending/c%2F1']);
  });

  it('turning on is flagged for a user confirmation in the description', () => {
    const t = followUpsModule.tools.find((x) => x.name === 'update_follow_ups');
    assert.match(t.description, /needs the workspace owner consenting/);
  });
});
