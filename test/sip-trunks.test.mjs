import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { sipNumbersModule } from '../dist/tools/sip-numbers.js';
import { buildTrunkPayload, parseSipHost, sipTrunksModule } from '../dist/tools/sip-trunks.js';

/** Fake Convocore API with the same rules as SipRouters: nothing is saved before all four stages pass. */
const HOST = 'sip.example.com';
let server, store, trunks, phones, sessions, requests, failStage;

const trunk = (id, username, password, extra = {}) => ({
  id, asteriskTrunkId: `ast-${id}`, friendlyName: id, provider: 'custom', endpointName: `ep-${id}`, host: HOST, port: 5060,
  username, password, sipAuthMode: 'register', sipTransport: 'udp',
  customProviderConfig: { code: 'sip-example-com', name: HOST, sampleRate: 8000, codec: 'alaw' },
  metadata: { workspaceId: 'ws', connectionStatus: 'connected', validatedAtUNIX: 1, verificationEvidence: { secret: password } },
  ...extra,
});

function route(method, path, body) {
  const run = /^\/sip\/trunks\/verification-sessions\/([^/]+)\/(run-stage|finalize)$/.exec(path);
  if (method === 'GET' && path === '/sip/trunks') return { sipTrunks: trunks };
  if (method === 'GET' && path === '/sip/phones') return { phones };
  if (method === 'POST' && path === '/sip/trunks/verification-sessions') {
    const id = `s${sessions.size + 1}`;
    sessions.set(id, { id, mode: body.mode, trunkId: body.trunkId, payload: body.sipTrunk, stages: {} });
    return { session: sessions.get(id) };
  }
  if (run?.[2] === 'run-stage') {
    const session = sessions.get(run[1]);
    const passed = body.stage !== failStage;
    session.stages[body.stage] = { passed, message: passed ? 'ok' : 'login rejected', checks: [{ key: body.stage, ok: passed, detail: 'd' }] };
    return { session };
  }
  if (run?.[2] === 'finalize') {
    const session = sessions.get(run[1]);
    assert.equal(Object.values(session.stages).filter((s) => s.passed).length, 4);
    if (session.mode === 'edit') Object.assign(trunks.find((t) => t.id === session.trunkId), session.payload);
    else trunks.push(trunk(`new${trunks.length}`, session.payload.username, session.payload.password, session.payload));
    const saved = session.mode === 'edit' ? trunks.find((t) => t.id === session.trunkId) : trunks.at(-1);
    return { success: true, sipTrunkId: saved.id, asteriskTrunkId: saved.asteriskTrunkId, session };
  }
  if (method === 'POST' && path === '/sip/phone-numbers') {
    if (body.phoneNumber === '+390000000099') return [409, { message: 'already connected' }];
    return { phone: { phoneNumber: body.phoneNumber, agentId: body.agentId } };
  }
  if (method === 'DELETE' && path.startsWith('/sip/trunks/')) {
    trunks = trunks.filter((t) => t.id !== path.split('/').pop());
    return { success: true };
  }
  return [404, { message: 'no route' }];
}

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      const path = req.url.replace(/^\/v3/, '').replace(/\?.*/, '');
      requests.push({ method: req.method, path, body });
      const out = route(req.method, path, body);
      const [status, json] = Array.isArray(out) ? out : [200, out];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  store = createRequestContext({ workspaceSecret: 's', apiRegion: 'eu-gcp', baseUrl: `http://127.0.0.1:${server.address().port}/v3` });
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  trunks = [trunk('one', 'user1', 'pw-one')];
  phones = [{ id: 'p1', phoneNumber: '+390000000001', phoneType: 'sip', agentId: 'a1', asteriskTrunkId: 'ast-one' }];
  sessions = new Map();
  requests = [];
  failStage = null;
});

async function call(name, args, module = sipTrunksModule) {
  const result = await runWithRequestContext(store, () => module.handlers[name](args));
  const text = result.content[0].text;
  assert.ok(!/pw-/.test(text), `a password leaked: ${text}`);
  return { ...JSON.parse(text), isError: result.isError };
}
const stagesRun = () => requests.filter((r) => r.path.endsWith('run-stage')).map((r) => r.body.stage);
const create = { action: 'create', host: HOST, username: 'user2', password: 'pw-two', phoneNumber: '+390000000002', testPhoneNumber: '+390000000009', agentId: 'a2' };

describe('SIP trunk tools', () => {
  it('lists trunks with their numbers and never a password, also through sip_numbers_read', async () => {
    const out = await call('sip_trunks_read', {});
    assert.equal(out.sipTrunks[0].hasPassword, true);
    assert.equal(out.sipTrunks[0].numbers[0].agentId, 'a1');
    const old = await call('sip_numbers_read', { action: 'trunks', mode: 'full' }, sipNumbersModule);
    assert.equal(old.sipTrunks[0].username, 'user1');
    assert.equal((await call('sip_trunks_read', { action: 'get', trunkId: 'ast-one' })).sipTrunk.id, 'one');
  });

  it('adds a second account on the same host and leaves the first alone', async () => {
    const first = structuredClone(trunks[0]);
    const out = await call('sip_trunks_write', create);
    assert.equal(out.success, true);
    assert.deepEqual(stagesRun(), ['network', 'auth', 'numbers', 'testCall']);
    assert.deepEqual(trunks[0], first);
    assert.deepEqual([trunks[1].username, trunks[1].password, trunks[1].sipAuthMode], ['user2', 'pw-two', 'register']);
    assert.notEqual(trunks[1].endpointName, trunks[0].endpointName);
    assert.equal(trunks[1].customProviderConfig.codec, 'alaw');
    assert.equal(out.number.agentId, 'a2');
    const testCall = requests.find((r) => r.body?.stage === 'testCall').body;
    assert.deepEqual([testCall.sourcePhoneNumber, testCall.testPhoneNumber], ['+390000000002', '+390000000009']);
  });

  it('refuses to add a login that already has a trunk', async () => {
    const out = await call('sip_trunks_write', { ...create, host: 'SIP.example.com', username: 'USER1' });
    assert.match(out.message, /trunk one .*action=update/);
    assert.equal(sessions.size, 0);
  });

  it('updates only the password of one trunk', async () => {
    trunks.push(trunk('two', 'user2', 'pw-two'));
    const second = structuredClone(trunks[1]);
    const out = await call('sip_trunks_write', { action: 'update', trunkId: 'one', password: 'pw-new', testPhoneNumber: '+390000000009' });
    assert.equal(out.success, true);
    assert.deepEqual([trunks[0].username, trunks[0].password, trunks[0].endpointName], ['user1', 'pw-new', 'ep-one']);
    assert.deepEqual(trunks[1], second);
    assert.equal(requests.find((r) => r.body?.stage === 'testCall').body.sourcePhoneNumber, '+390000000001');
  });

  it('stops at a failed check, before the call, and saves nothing', async () => {
    failStage = 'auth';
    const out = await call('sip_trunks_write', create);
    assert.equal(out.success, false);
    assert.equal(out.failedStage, 'auth');
    assert.deepEqual(stagesRun(), ['network', 'auth']);
    assert.equal(trunks.length, 1);
  });

  it('needs a test phone before anything is sent', async () => {
    const out = await call('sip_trunks_write', { ...create, testPhoneNumber: undefined });
    assert.match(out.message, /testPhoneNumber is required/);
    assert.equal(requests.length, 0);
  });

  it('verify places no call and saves nothing', async () => {
    const out = await call('sip_trunks_write', { action: 'verify', host: HOST, username: 'user2', password: 'pw-two' });
    assert.equal(out.success, true);
    assert.deepEqual(stagesRun(), ['network', 'auth']);
    assert.equal(trunks.length, 1);
  });

  it('says the trunk exists when only its number could not be added', async () => {
    const out = await call('sip_trunks_write', { ...create, phoneNumber: '+390000000099' });
    assert.equal(out.success, true);
    assert.match(out.numberError, /trunk was created/);
  });

  it('deletes only with confirm, and only a trunk of the workspace', async () => {
    assert.match((await call('sip_trunks_write', { action: 'delete', trunkId: 'one' })).message, /confirm=true/);
    assert.match((await call('sip_trunks_write', { action: 'delete', trunkId: 'x', confirm: true })).message, /No SIP trunk/);
    const out = await call('sip_trunks_write', { action: 'delete', trunkId: 'one', confirm: true });
    assert.equal(out.deleted.numbers[0].phoneNumber, '+390000000001');
    assert.equal(trunks.length, 0);
  });
});

describe('SIP trunk payload', () => {
  it('reads the host out of a SIP URI', () => {
    assert.deepEqual(parseSipHost('sip:me@sip.example.com:5080;transport=udp'), { host: HOST, port: 5080 });
    assert.deepEqual(parseSipHost(' sip.example.com '), { host: HOST });
  });

  it('keeps the mode of a trunk, moves a From user that repeated the login, and needs a login unless ip', () => {
    const current = trunk('one', 'user1', 'pw-one', { sipAuthMode: 'digest', sipFromUser: 'user1' });
    const next = buildTrunkPayload({ action: 'update', username: 'user9' }, current);
    assert.deepEqual([next.sipAuthMode, next.sipFromUser, next.password], ['digest', 'user9', 'pw-one']);
    assert.equal(buildTrunkPayload({ action: 'create', host: '203.0.113.5' }).sipAuthMode, 'ip');
    assert.throws(() => buildTrunkPayload({ action: 'create', host: HOST, authMode: 'register' }), /username and password/);
  });

  it('never reuses the shared provider code of another codec', () => {
    const next = buildTrunkPayload({ action: 'create', host: HOST, codec: 'ulaw' }, undefined, trunks);
    assert.equal(next.customProviderConfig.code, 'sip-example-com-ulaw');
  });
});
