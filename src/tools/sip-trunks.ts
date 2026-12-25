/**
 * SIP trunks (a provider host + login): list, verify, create, update and delete them.
 *
 * Saving a trunk goes through the API's verification session, the same gate as SIP > Import SIP trunk in
 * the dashboard: network, auth, numbers, then a live test call. Nothing is saved unless all four pass.
 * API answers here carry the SIP password (trunk records, session payloads), so nothing from them is
 * returned as is: publicTrunk and stageSummary pick the fields the caller may see.
 */

import { randomBytes } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import type { ConvocoreClient } from '../convocore-client.js';
import { type ToolModule, wrapHandler, requireFor, READ_ANNOTATIONS, WRITE_ANNOTATIONS } from './helpers.js';
import { cautioned, requireConfirm } from './caution.js';
import { parseStrict } from '../strict-args.js';

const AUTH_MODES = ['register', 'digest', 'ip'] as const;
const CODECS = ['ulaw', 'alaw', 'pcm16'] as const;
const STAGES = ['network', 'auth', 'numbers', 'testCall'] as const;
type Stage = (typeof STAGES)[number];

const ReadSchema = z.object({
  action: z.enum(['list', 'get']).default('list'),
  trunkId: z.string().optional(),
});

const WriteSchema = z.object({
  action: z.enum(['verify', 'create', 'update', 'delete']),
  trunkId: z.string().optional(),
  friendlyName: z.string().trim().min(1).optional(),
  host: z.string().trim().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().trim().optional(),
  password: z.string().optional(),
  authMode: z.enum(AUTH_MODES).optional(),
  transport: z.enum(['udp', 'tcp']).optional(),
  fromUser: z.string().trim().optional(),
  codec: z.enum(CODECS).optional(),
  phoneNumber: z.string().trim().optional(),
  agentId: z.string().trim().optional(),
  testPhoneNumber: z.string().trim().optional(),
  confirm: z.boolean().optional(),
});
type WriteArgs = z.infer<typeof WriteSchema>;

const lower = (value: unknown) => String(value ?? '').trim().toLowerCase();
const slug = (value: string) => lower(value).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'sip';

/** "sips:user@sip.example.com:5080" -> host and port. */
export function parseSipHost(raw: string): { host: string; port?: number } {
  const bare = raw.trim().replace(/^sips?:(\/\/)?/i, '').replace(/^.*@/, '').replace(/[;/?].*$/, '');
  const match = /^([^:]+):(\d+)$/.exec(bare);
  return match ? { host: match[1], port: Number(match[2]) } : { host: bare };
}

const authModeOf = (trunk: any): string =>
  trunk?.sipAuthMode || trunk?.metadata?.sipAuthMode || (trunk?.username && trunk?.password ? 'register' : 'ip');

/** What a caller may see of a trunk. Never the password. */
export function publicTrunk(trunk: any, phones: any[] = []) {
  const meta = trunk?.metadata ?? {};
  return {
    id: trunk?.id,
    asteriskTrunkId: trunk?.asteriskTrunkId,
    friendlyName: trunk?.friendlyName,
    host: trunk?.host,
    port: trunk?.port,
    username: trunk?.username || undefined,
    hasPassword: Boolean(trunk?.password),
    authMode: authModeOf(trunk),
    transport: trunk?.sipTransport || meta.sipTransport || 'udp',
    codec: trunk?.customProviderConfig?.codec,
    lastVerification: {
      status: meta.connectionStatus ?? 'unknown',
      at: meta.validatedAtUNIX ? new Date(meta.validatedAtUNIX).toISOString() : null,
    },
    numbers: phones
      .filter((p) => p?.asteriskTrunkId && p.asteriskTrunkId === trunk?.asteriskTrunkId)
      .map((p) => ({ phoneId: p.id, phoneNumber: p.phoneNumber, agentId: p.agentId || null })),
  };
}

const STATUS_NOTE =
  'lastVerification is the result of the last setup check, not the live registration state. Passwords are never returned.';

async function loadTrunks(client: ConvocoreClient): Promise<{ trunks: any[]; phones: any[]; phonesError?: string }> {
  // workspaceId is required by the routes' schema but the API always uses the caller's workspace.
  const query = { workspaceId: 'me' };
  const [trunks, phones] = await Promise.allSettled([
    client.api('GET', '/sip/trunks', { query }),
    client.api('GET', '/sip/phones', { query }),
  ]);
  if (trunks.status === 'rejected') throw trunks.reason;
  return {
    trunks: Array.isArray(trunks.value?.sipTrunks) ? trunks.value.sipTrunks : [],
    phones: phones.status === 'fulfilled' && Array.isArray(phones.value?.phones) ? phones.value.phones : [],
    ...(phones.status === 'rejected' ? { phonesError: 'The numbers could not be loaded; try again.' } : {}),
  };
}

/** The workspace's trunks without passwords (also behind sip_numbers_read action=trunks). */
export async function listPublicTrunks(client: ConvocoreClient) {
  const { trunks, phones, phonesError } = await loadTrunks(client);
  return {
    sipTrunks: trunks.map((t) => publicTrunk(t, phones)),
    count: trunks.length,
    note: STATUS_NOTE,
    ...(phonesError ? { phonesError } : {}),
  };
}

function findTrunk(trunks: any[], trunkId: string) {
  const trunk = trunks.find((t) => t?.id === trunkId || t?.asteriskTrunkId === trunkId);
  if (!trunk) throw new Error(`No SIP trunk "${trunkId}" in this workspace. Use sip_trunks_read for the ids.`);
  return trunk;
}

/** The API's trunk payload: `current` (for an update) with the caller's changes on top. */
export function buildTrunkPayload(v: WriteArgs, current?: any, siblings: any[] = []) {
  const parsed = v.host ? parseSipHost(v.host) : { host: String(current?.host ?? ''), port: undefined };
  const username = v.username ?? String(current?.username ?? '');
  const password = v.password ?? String(current?.password ?? '');
  const newLogin = v.username !== undefined || v.password !== undefined;
  const hasLogin = Boolean(username && password);
  const kept = current && authModeOf(current);
  // A login added to an IP trunk is meant to be used; otherwise an update keeps its mode.
  const authMode = v.authMode ?? (kept && !(kept === 'ip' && newLogin && hasLogin) ? kept : hasLogin ? 'register' : 'ip');
  if (authMode !== 'ip' && !hasLogin) throw new Error(`username and password are required for authMode=${authMode}`);

  const oldFrom = current?.sipFromUser || current?.metadata?.sipFromUser || '';
  // A From user that just repeated the old login has to follow the new one.
  const fromUser = v.fromUser ?? (oldFrom && lower(oldFrom) === lower(current?.username) ? username : oldFrom);
  const transport = v.transport ?? (current?.sipTransport || current?.metadata?.sipTransport || 'udp');
  const realm = current?.sipAuthRealm || current?.metadata?.sipAuthRealm || '*';
  const friendlyName = v.friendlyName ?? current?.friendlyName ?? (username ? `${parsed.host} (${username})` : parsed.host);

  const sibling = siblings.find((t) => lower(t?.host) === lower(parsed.host));
  const codec = v.codec ?? current?.customProviderConfig?.codec ?? sibling?.customProviderConfig?.codec ?? 'ulaw';
  // Provider settings are stored on the SIP server by code and shared by every trunk with that code, so
  // the codec is part of it: a trunk with another codec never changes one that already works.
  const customProviderConfig =
    current?.customProviderConfig && !v.codec
      ? current.customProviderConfig
      : { code: `${slug(parsed.host)}-${codec}`, name: parsed.host, sampleRate: 8000, codec };

  return {
    provider: current?.provider ?? 'custom',
    friendlyName,
    // Unique on the whole SIP server, so a name derived from the host alone would clash with the first trunk.
    endpointName: current?.endpointName ?? `${slug(friendlyName)}-${randomBytes(4).toString('hex')}`,
    host: parsed.host,
    port: v.port ?? parsed.port ?? current?.port ?? 5060,
    username,
    password,
    sipTransport: transport,
    sipAuthMode: authMode,
    sipFromUser: fromUser,
    sipAuthRealm: realm,
    ...((current?.provider ?? 'custom') === 'custom' ? { customProviderConfig } : {}),
  };
}

function stageSummary(stage: any) {
  return {
    passed: Boolean(stage?.passed),
    message: stage?.message,
    checks: (Array.isArray(stage?.checks) ? stage.checks : []).map((c: any) => ({ check: c?.key, ok: c?.ok, detail: c?.detail })),
  };
}

type StageResults = Partial<Record<Stage, ReturnType<typeof stageSummary>>>;

/** Runs the stages in order and stops at the first that fails. */
async function runStages(
  client: ConvocoreClient,
  start: { mode: 'create' | 'edit'; trunkId?: string; sipTrunk: unknown },
  stages: readonly Stage[],
  call: { testPhoneNumber?: string; sourcePhoneNumber?: string } = {}
): Promise<{ sessionId: string; failed?: Stage; stages: StageResults }> {
  const started: any = await client.api('POST', '/sip/trunks/verification-sessions', { body: start });
  const sessionId = String(started?.session?.id ?? '');
  if (!sessionId) throw new Error('The API did not start a SIP verification session. Nothing was saved.');
  const results: StageResults = {};
  for (const stage of stages) {
    const ran: any = await client.api('POST', `/sip/trunks/verification-sessions/${encodeURIComponent(sessionId)}/run-stage`, {
      body: { sessionId, stage, ...(stage === 'testCall' ? call : {}) },
    });
    const result = stageSummary(ran?.session?.stages?.[stage]);
    results[stage] = result;
    if (!result.passed) return { sessionId, failed: stage, stages: results };
  }
  return { sessionId, stages: results };
}

function failedStage(run: { failed?: Stage; stages: StageResults }) {
  return {
    success: false,
    message: `Nothing was saved: the ${run.failed} check failed. ${run.stages[run.failed!]?.message ?? ''}`.trim(),
    failedStage: run.failed,
    stages: run.stages,
  };
}

const tools: Tool[] = [
  {
    name: 'sip_trunks_read',
    description:
      'Read the SIP trunks (SIP accounts: provider host + login) of the workspace. action=list (default) or get (trunkId). Each trunk shows its host, username, auth mode, the numbers on it with their agents, and the result of its last setup check (not the live registration state). Passwords are never returned, only hasPassword. Several trunks can share a host, one per username.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get'], description: 'Default list.' },
        trunkId: { type: 'string', description: 'For get: the trunk id or asteriskTrunkId.' },
      },
    },
  },
  {
    name: 'sip_trunks_write',
    description:
      'Add, change or delete a SIP trunk (a provider host + login). action=create: a new trunk; several accounts on the SAME host are fine, each as its own trunk with its own username, as long as they all use authMode=register. action=update: change the login or settings of trunkId; send only what changes. create and update place ONE REAL CALL from phoneNumber (a number of that SIP account) to testPhoneNumber (a phone the user can pick up): ask for both numbers and tell the user it will ring. Nothing is saved unless the network, login and call checks pass. action=verify: check host and login only, no call, nothing saved; do not run it on a login that is already in use as a trunk. action=delete: delete the trunk AND every number on it (confirm=true). Takes up to a minute; if it times out, check sip_trunks_read before retrying. More numbers, or moving one to another agent: sip_numbers_write.',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['verify', 'create', 'update', 'delete'] },
        trunkId: { type: 'string', description: 'For update and delete: the trunk id from sip_trunks_read.' },
        friendlyName: { type: 'string', description: 'Label shown in the dashboard. Default: host and username.' },
        host: { type: 'string', description: 'SIP domain or IP of the provider, e.g. sip.telnyx.com. Required for create and verify.' },
        port: { type: 'number', description: 'Default 5060.' },
        username: { type: 'string', description: 'SIP username / auth ID from the provider (not the portal login).' },
        password: { type: 'string', description: 'SIP password. Never repeat it back. Omit on update to keep the stored one.' },
        authMode: {
          type: 'string',
          enum: [...AUTH_MODES],
          description: 'register (default with a login): register with the provider. digest: log in per call only. ip: the provider allowlists our IP, no login.',
        },
        transport: { type: 'string', enum: ['udp', 'tcp'], description: 'Default udp.' },
        fromUser: { type: 'string', description: 'SIP From user, only if the provider needs one that differs from the username.' },
        codec: { type: 'string', enum: [...CODECS], description: 'Default ulaw, or that of another trunk on the host. European providers often need alaw.' },
        phoneNumber: {
          type: 'string',
          description: 'A number of this SIP account in E.164: the caller of the test call. create also adds it to the trunk. Required for create; on update defaults to a number already on the trunk.',
        },
        agentId: { type: 'string', description: 'For create: the agent that answers phoneNumber.' },
        testPhoneNumber: { type: 'string', description: 'For create and update: the phone that gets the test call, E.164. Only a number the user gave for this.' },
        confirm: { type: 'boolean', description: 'For delete: must be true, after the user confirmed the trunk and its numbers.' },
      },
      required: ['action'],
    },
  },
];

export const sipTrunksModule: ToolModule = {
  tools: cautioned(tools, 'sip_trunks_write'),
  handlers: {
    sip_trunks_read: wrapHandler('sip_trunks_read', async (args) => {
      const v = ReadSchema.parse(args ?? {});
      const client = getActiveClient();
      if (v.action === 'list') return listPublicTrunks(client);
      requireFor('get', v, 'trunkId');
      const { trunks, phones, phonesError } = await loadTrunks(client);
      return {
        sipTrunk: publicTrunk(findTrunk(trunks, v.trunkId!), phones),
        note: STATUS_NOTE,
        ...(phonesError ? { phonesError } : {}),
      };
    }),
    sip_trunks_write: wrapHandler('sip_trunks_write', async (args) => {
      const v = parseStrict(WriteSchema, args, 'sip_trunks_write');
      const client = getActiveClient();

      if (v.action === 'delete') {
        requireFor('delete', v, 'trunkId');
        requireConfirm('delete', v.confirm);
        const { trunks, phones } = await loadTrunks(client);
        const trunk = publicTrunk(findTrunk(trunks, v.trunkId!), phones);
        await client.api('DELETE', `/sip/trunks/${encodeURIComponent(trunk.id)}`);
        return { success: true, message: 'SIP trunk deleted, with the numbers on it.', deleted: trunk };
      }

      if (v.action === 'verify') {
        requireFor('verify', v, 'host');
        const run = await runStages(client, { mode: 'create', sipTrunk: buildTrunkPayload(v) }, ['network', 'auth']);
        if (run.failed) return failedStage(run);
        return { success: true, message: 'Host and login checks passed. Nothing was saved.', stages: run.stages };
      }

      const updating = v.action === 'update';
      if (updating) requireFor('update', v, 'trunkId', 'testPhoneNumber');
      else requireFor('create', v, 'host', 'phoneNumber', 'testPhoneNumber');
      if (updating && v.agentId) throw new Error('agentId is for create. To move a number to another agent use sip_numbers_write action=assign.');

      const { trunks, phones } = await loadTrunks(client);
      const current = updating ? findTrunk(trunks, v.trunkId!) : undefined;
      const payload = buildTrunkPayload(v, current, trunks);
      const twin = trunks.find(
        (t) => t !== current && lower(t?.host) === lower(payload.host) && lower(t?.username) === lower(payload.username)
      );
      if (twin) {
        throw new Error(
          `Nothing was saved: trunk ${twin.id} ("${twin.friendlyName}") already uses this host and username. ` +
            'To change its password use action=update with that trunkId.'
        );
      }
      const sourcePhoneNumber = v.phoneNumber || (current && publicTrunk(current, phones).numbers[0]?.phoneNumber);
      if (!sourcePhoneNumber) throw new Error('phoneNumber is required: this trunk has no number yet to place the test call from.');

      const run = await runStages(
        client,
        { mode: updating ? 'edit' : 'create', trunkId: current?.id, sipTrunk: payload },
        STAGES,
        { testPhoneNumber: v.testPhoneNumber, sourcePhoneNumber }
      );
      if (run.failed) return failedStage(run);

      const saved: any = await client.api(
        'POST',
        `/sip/trunks/verification-sessions/${encodeURIComponent(run.sessionId)}/finalize`,
        { body: { sessionId: run.sessionId } }
      );
      const result: Record<string, unknown> = {
        success: true,
        message: updating ? 'SIP trunk updated.' : 'SIP trunk created.',
        trunkId: saved?.sipTrunkId,
        asteriskTrunkId: saved?.asteriskTrunkId,
        host: payload.host,
        username: payload.username || undefined,
        stages: run.stages,
      };
      if (updating) return result;

      // The trunk is saved by now: a number that fails must not make the whole call look failed.
      try {
        const added: any = await client.api('POST', '/sip/phone-numbers', {
          body: { phoneNumber: v.phoneNumber, trunkId: saved?.sipTrunkId, agentId: v.agentId || undefined },
        });
        result.number = added?.phone ?? added;
      } catch (error) {
        result.numberError = `The trunk was created but ${v.phoneNumber} was not added: ${
          error instanceof Error ? error.message : 'unknown error'
        } Add it with sip_numbers_write action=add.`;
      }
      return result;
    }),
  },
};
