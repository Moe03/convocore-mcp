import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { createRequestContext, runWithRequestContext } from '../dist/request-context.js';
import { dashboardChannelsModule } from '../dist/tools/dashboard-channels.js';
import { dashboardWorkspaceModule } from '../dist/tools/dashboard-workspace.js';

/** Fake gateway: records each POST /rpc/{procedure} and answers from `responses`. */
const calls = [];
const responses = new Map();
let server;
let store;
const handlers = { ...dashboardChannelsModule.handlers, ...dashboardWorkspaceModule.handlers };
const tools = [...dashboardChannelsModule.tools, ...dashboardWorkspaceModule.tools];

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const procedure = decodeURIComponent(req.url.replace('/v3/rpc/', ''));
      calls.push({ method: req.method, procedure, input: JSON.parse(raw || '{}').input });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, procedure, data: responses.get(procedure) ?? { ok: true } }));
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

async function call(name, args) {
  calls.length = 0;
  const result = await runWithRequestContext(store, () => handlers[name](args));
  return JSON.parse(result.content[0].text);
}

async function one(name, args) {
  const out = await call(name, args);
  assert.notEqual(out.success, false, `${name} ${JSON.stringify(args)} → ${out.message}`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  return { ...calls[0], out };
}

describe('gateway-backed tools', () => {
  it('unwrap the gateway envelope and apply light mode', async () => {
    responses.set('getWhatsappNumbers', [{ phoneId: 'p1', about: 'x'.repeat(900) }]);
    const light = await call('whatsapp_numbers_read', { action: 'list', agentId: 'a1' });
    assert.equal(light.mode, 'compact');
    assert.ok(light.data[0].about.length < 400);
    const full = await call('whatsapp_numbers_read', { action: 'list', agentId: 'a1', mode: 'full' });
    assert.equal(full[0].about.length, 900);
  });

  it('reject arguments the tool does not declare, so typos and credentials never pass silently', async () => {
    const out = await call('whatsapp_templates_read', {
      action: 'list', agentId: 'a1', phoneId: 'p1', longAccessToken: 'x', wabaId: 'y',
    });
    assert.equal(out.success, false);
    assert.match(out.message, /Valid keys: action, agentId, phoneId, mode/);
    assert.equal(calls.length, 0);
  });

  it('map friendly arguments to the procedure input', async () => {
    let r = await one('whatsapp_numbers_write', { action: 'reassign', agentId: 'a1', phoneId: 'p1', newAgentId: 'a2' });
    assert.equal(r.procedure, 'reassignWhatsappNumber');
    assert.deepEqual(r.input, { currentAgentId: 'a1', newAgentId: 'a2', phoneId: 'p1' });

    r = await one('whatsapp_numbers_write', { action: 'update_display_name', agentId: 'a1', phoneId: 'p1', displayName: 'Bakery' });
    assert.deepEqual(r.input, { agentId: 'a1', phoneId: 'p1', verified_name: 'Bakery' });

    r = await one('whatsapp_templates_write', { action: 'delete', agentId: 'a1', phoneId: 'p1', name: 'promo' });
    assert.equal(r.procedure, 'deleteTemplate');
    assert.deepEqual(r.input, { agentId: 'a1', phoneId: 'p1', templateName: 'promo' });

    for (const unsafe of [{}, { dry_run: true }, { dryRun: false }]) {
      const out = await call('whatsapp_campaigns_write', { action: 'run', agentId: 'a1', campaignId: 'c1', ...unsafe });
      assert.equal(out.success, false, JSON.stringify(unsafe));
    }
    r = await one('whatsapp_campaigns_write', { action: 'run', agentId: 'a1', campaignId: 'c1', dryRun: false, confirmSend: true });
    assert.equal(r.procedure, 'waCampaignRouter.runWACampaign');
    assert.deepEqual(r.input, { agentId: 'a1', campaignId: 'c1', dryRun: false });

    r = await one('workspace_read', { action: 'log', logId: 7 });
    assert.deepEqual(r.input, { id: 7 });

    r = await one('code_tools', { action: 'ai_edit', agentId: 'a1', code: 'return 1', userRequest: 'add tax' });
    assert.equal(r.procedure, 'codeTool.aiEdit');
    assert.deepEqual(r.input, { agentId: 'a1', userRequest: 'add tax', currentCode: 'return 1' });

    r = await one('tool_sharing', { action: 'copy', toolId: 't1', targetAgentId: 'a2' });
    assert.deepEqual(r.input, { sourceToolId: 't1', targetAgentId: 'a2' });

    r = await one('agent_backups_read', { action: 'list', agentId: 'a1', limit: 5, cursor: 'b9' });
    assert.equal(r.procedure, 'listAgentBackups');
    assert.deepEqual(r.input, { agentId: 'a1', limit: 5, cursor: 'b9' });

    r = await one('agent_backups_read', { action: 'list', agentId: 'a1' });
    assert.deepEqual(r.input, { agentId: 'a1' });

    r = await one('agent_backups_read', { action: 'get', agentId: 'a1', backupId: 'b1' });
    assert.equal(r.procedure, 'getAgentBackup');
    assert.deepEqual(r.input, { agentId: 'a1', backupId: 'b1' });

    r = await one('agent_backups_write', { action: 'create', agentId: 'a1' });
    assert.equal(r.procedure, 'saveAgentBackup');
    assert.deepEqual(r.input, { agentId: 'a1' });
  });

  it('fill the WhatsApp account id of a new campaign from the sending number', async () => {
    responses.set('getWhatsappNumbers', [{ phoneId: 'p1', wabaId: 'waba-1', phoneNumber: '+2010' }]);
    const out = await call('whatsapp_campaigns_write', {
      action: 'create',
      agentId: 'a1',
      campaign: { name: 'Promo', leadGroupName: 'vip', phoneId: 'p1', templateId: 't', templateName: 'promo', templateLanguage: 'en' },
    });
    assert.notEqual(out.success, false);
    assert.deepEqual(calls.map((c) => c.procedure), ['getWhatsappNumbers', 'waCampaignRouter.createWACampaign']);
    assert.deepEqual(calls[1].input, {
      channelType: 'whatsapp', name: 'Promo', leadGroupName: 'vip', phoneId: 'p1', templateId: 't',
      templateName: 'promo', templateLanguage: 'en', wabaId: 'waba-1', phoneNumber: '+2010', agentId: 'a1',
    });

    const bad = await call('whatsapp_campaigns_write', { action: 'create', agentId: 'a1', campaign: { name: 'x', phoneId: 'other' } });
    assert.equal(bad.success, false);
  });

  it('read the notifications inbox and acknowledge items', async () => {
    let r = await one('notifications_read', { action: 'list', agentId: 'a1', limit: 5, includeAcknowledged: true });
    assert.equal(r.procedure, 'getWhatsappTemplateEvents');
    assert.deepEqual(r.input, { agentId: 'a1', includeAcknowledged: true, limit: 5 });

    r = await one('notifications_write', { action: 'acknowledge', eventIds: ['e1'] });
    assert.equal(r.procedure, 'ackWhatsappTemplateEvents');
    assert.deepEqual(r.input, { eventIds: ['e1'] });

    r = await one('notifications_write', { action: 'acknowledge_all', agentId: 'a1', all: true });
    assert.deepEqual(r.input, { agentId: 'a1', all: true });
  });

  it('reject unknown actions and missing inputs before any request', async () => {
    for (const [tool, args] of [
      ['whatsapp_numbers_write', { action: 'remove', agentId: 'a1' }],
      ['whatsapp_numbers_write', { action: 'explode', agentId: 'a1', phoneId: 'p1' }],
      ['whatsapp_numbers_write', { action: 'constructor', agentId: 'a1', phoneId: 'p1' }],
      ['contacts_write', { action: 'merge', agentId: 'a1', sourceIdentityId: 's' }],
      ['email_channel_write', { action: 'create_inbox', domainId: 'd1' }],
      ['workspace_write', { action: 'set_form_submit_emails' }],
    ]) {
      const out = await call(tool, args);
      assert.equal(out.success, false, `${tool} ${args.action}`);
      assert.equal(calls.length, 0);
    }
  });

  it('every action runs, and only calls procedures the API gateway allows', async () => {
    const allowlistPath = '../custom-vf-nextjs/vg-docker/src/+v3/trpc-routers/dashboard-rpc-router.ts';
    let allowed = null;
    try {
      const source = readFileSync(new URL(`../${allowlistPath}`, import.meta.url), 'utf8');
      const block = source.slice(source.indexOf('export const RPC_ALLOWLIST'), source.indexOf('/** Credential fields'));
      allowed = new Set([...block.matchAll(/^\s+"?([A-Za-z0-9_.]+)"?: (?:plain|\{)/gm)].map((m) => m[1]));
    } catch {
      // Backend repo not checked out next to this one: skip the cross-repo part.
    }

    const sample = {
      agentId: 'a1', phoneId: 'p1', newAgentId: 'a2', displayName: 'n', enabled: true, name: 'n', category: 'UTILITY',
      language: 'en', templateId: 't', components: [], campaignId: 'c', campaign: { phoneId: 'p1', wabaId: 'w' },
      pageId: 'pg', userId: 'u', phoneNumber: '+1', testPhoneNumber: '+1', domain: 'd.com', domainId: 'd', inboxId: 'i',
      localPart: 'support', reply: {}, connectionId: 'cn', moduleApiName: 'Leads', agentIds: ['a1'],
      selectedEventTypes: [], config: {}, identityId: 'id', sourceIdentityId: 's', targetIdentityId: 't',
      convoIds: ['c'], consentStatus: 'granted', backupId: 'b', snapshotId: 's', code: 'return 1', userRequest: 'r',
      tool: {}, toolId: 't', targetAgentId: 'a2', targetAgentIds: ['a2'], access: 'workspace', scope: 'workspace',
      agentPrompt: 'p', logId: 1, traceId: 'tr', autoBilling: false, keys: {},
      query: 'select id from Leads where id is not null', recordId: '1', recordIds: ['1'], records: [{ Last_Name: 'x' }],
      eventIds: ['e1'], all: true, includeAcknowledged: false, limit: 10,
      title: 't', content: 'c', type: 'google_calendar', settings: {}, formSubmitEmailsEnabled: true, branding: {}, kind: 'logo',
      messageId: '1783539410820004700', folderId: '7077395000000008014', searchKey: 'invoice', to: ['a@b.com'], subject: 's',
      draftId: '1783539410820006000', messageIds: ['1783539410820004700'], destFolderId: '7077395000000008018', flag: 'important',
      labelIds: ['7077395000000040001'], labelId: '7077395000000040001', name: 'Leads',
    };
    responses.set('zohoMail.listFolders', { folders: [{ folderId: '7077395000000008016', name: 'Drafts', type: 'Drafts' }] });
    let actions = 0;
    for (const tool of tools) {
      for (const action of tool.inputSchema.properties.action.enum) {
        const accepted = Object.fromEntries(
          Object.entries({ ...sample, dryRun: true, confirm: true }).filter(([key]) => key in tool.inputSchema.properties)
        );
        const out = await call(tool.name, { ...accepted, action });
        assert.notEqual(out.success, false, `${tool.name} ${action} → ${out.message}`);
        const last = calls[calls.length - 1];
        if (allowed) assert.ok(allowed.has(last.procedure), `${tool.name} ${action} calls ${last.procedure}, not allow-listed`);
        actions += 1;
      }
    }
    assert.ok(actions >= 85, `expected the full action set, ran ${actions}`);
  });
});

describe('zoho crm record tools', () => {
  it('fill in connectionId when the workspace has one Zoho account, and pass the operation', async () => {
    responses.set('zohoCrm.listConnections', [{ id: 'zc1', orgName: 'Acme' }]);
    await call('zoho_crm_records_read', { action: 'list', moduleApiName: 'Leads', perPage: 200 });
    assert.deepEqual(calls.map((c) => c.procedure), ['zohoCrm.listConnections', 'zohoCrm.listRecords']);
    const list = calls[1];
    assert.equal(list.procedure, 'zohoCrm.listRecords');
    assert.deepEqual(list.input, { connectionId: 'zc1', moduleApiName: 'Leads', perPage: 200 });

    await call('zoho_crm_records_write', { action: 'update', moduleApiName: 'Leads', records: [{ id: '1', Lead_Status: 'New' }] });
    const write = calls[calls.length - 1];
    assert.equal(write.procedure, 'zohoCrm.writeRecords');
    assert.equal(write.input.operation, 'update');
    assert.equal(write.input.connectionId, 'zc1');
  });

  it('ask for connectionId when several Zoho accounts are connected', async () => {
    responses.set('zohoCrm.listConnections', [{ id: 'zc1' }, { id: 'zc2', orgName: 'Other' }]);
    const out = await call('zoho_crm_records_read', { action: 'search', moduleApiName: 'Leads', email: 'a@b.com' });
    assert.equal(out.success, false);
    assert.match(out.message, /zc2 \(Other\)/);
    responses.delete('zohoCrm.listConnections');
  });
});

describe('zoho mail tools', () => {
  it('use the only mailbox with MCP access on, and map each update action to its op', async () => {
    responses.set('zohoMail.listConnections', [
      { id: 'zm-off', email: 'off@x.com', mcpAccess: false },
      { id: 'zm-on', email: 'admin@voiceglow.org', mcpAccess: true },
    ]);
    calls.length = 0;
    await call('zoho_mail_read', { action: 'list_messages', status: 'unread', limit: 5 });
    assert.deepEqual(calls.map((c) => c.procedure), ['zohoMail.listConnections', 'zohoMail.listMessages']);
    assert.deepEqual(calls[1].input, { connectionId: 'zm-on', status: 'unread', limit: 5 });

    await call('zoho_mail_write', { action: 'move', messageIds: ['1'], destFolderId: '2' });
    assert.deepEqual(calls[calls.length - 1].input, { connectionId: 'zm-on', messageIds: ['1'], destFolderId: '2', op: 'move' });

    await call('zoho_mail_write', { action: 'mark_read', messageIds: ['1'] });
    assert.equal(calls[calls.length - 1].input.op, 'mark_read');
    responses.delete('zohoMail.listConnections');
  });

  it('explain how to turn MCP access on when no mailbox allows it', async () => {
    responses.set('zohoMail.listConnections', [{ id: 'zm-off', email: 'off@x.com', mcpAccess: false }]);
    calls.length = 0;
    const out = await call('zoho_mail_read', { action: 'list_folders' });
    assert.equal(out.success, false);
    assert.match(out.message, /Allow MCP access/);
    assert.match(out.message, /off@x\.com/);
    assert.deepEqual(calls.map((c) => c.procedure), ['zohoMail.listConnections']);
    responses.delete('zohoMail.listConnections');
  });

  it('delete_draft finds the Drafts folder', async () => {
    responses.set('zohoMail.listFolders', { folders: [{ folderId: '99', name: 'Drafts', type: 'Drafts' }] });
    calls.length = 0;
    await call('zoho_mail_write', { action: 'delete_draft', connectionId: 'zm-on', draftId: '555' });
    assert.deepEqual(calls[1], {
      method: 'POST',
      procedure: 'zohoMail.deleteMessages',
      input: { connectionId: 'zm-on', folderId: '99', messageIds: ['555'] },
    });
  });
});
