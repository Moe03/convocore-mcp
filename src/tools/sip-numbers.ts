/**
 * SIP trunk numbers (Telnyx and other providers): list them, add one to a trunk and an agent,
 * attach / move one to another agent, detach it, or remove it. Backed by the public v3 API
 * (/v3/sip/phones, /v3/sip/phone-numbers...), the same logic as SIP > trunk > Add Number in the dashboard.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import {
  type ToolModule,
  wrapHandler,
  LightModeField,
  LightModeProperty,
  applyLightMode,
  requireFor,
  READ_ANNOTATIONS,
  WRITE_ANNOTATIONS,
} from './helpers.js';
import { cautioned } from './caution.js';
import { listPublicTrunks } from './sip-trunks.js';

const phoneIdProperty = {
  type: 'string',
  description:
    'The number to act on: its id from sip_numbers_read (action=list), or the number itself in E.164 (e.g. +4723506948).',
} as const;

const ReadSchema = z.object({
  action: z.enum(['list', 'get', 'trunks']).default('list'),
  phoneId: z.string().optional(),
  trunkId: z.string().optional(),
  agentId: z.string().optional(),
  mode: LightModeField,
});

const WriteSchema = z.object({
  action: z.enum(['add', 'assign', 'detach', 'remove']),
  phoneId: z.string().optional(),
  phoneNumber: z.string().optional(),
  trunkId: z.string().optional(),
  agentId: z.string().optional(),
  mode: LightModeField,
});

/** A phone id or an E.164 number, safe in a URL path (+ must be %2B). */
const pathId = (value: string) => encodeURIComponent(value.trim());

const tools: Tool[] = [
  {
    name: 'sip_numbers_read',
    description:
      'Read the phone numbers on the workspace SIP trunks (Telnyx, Zadarma, any provider imported under SIP) and which agent each is on. action=list (default): all SIP numbers, optionally only one trunk (trunkId) or one agent (agentId). action=get: one number by phoneId or E.164 number. action=trunks: the SIP trunks (same as sip_trunks_read), whose id or asteriskTrunkId is the trunkId for sip_numbers_write action=add. Twilio voice numbers are in get_agent_phone; SMS numbers in sms_numbers_read.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'trunks'], description: 'Default list.' },
        phoneId: phoneIdProperty,
        trunkId: { type: 'string', description: 'For list: only this trunk (its asteriskTrunkId).' },
        agentId: { type: 'string', description: 'For list: only the numbers on this agent.' },
        mode: LightModeProperty,
      },
    },
  },
  {
    name: 'sip_numbers_write',
    description:
      'Manage the phone numbers on the workspace SIP trunks (the trunks and their logins: sip_trunks_write). action=add: add phoneNumber (E.164) to trunkId, attached to agentId when given (same as SIP > trunk > Add Number in the dashboard); a number already connected to Convocore is refused. action=assign: put the number (phoneId) on agentId; if it is on another agent it MOVES, and inbound calls plus outbound calls from it switch to the new agent. action=detach: take the number off its agent; it stays on the trunk and no agent answers it until assigned again. action=remove: delete the number from Convocore and the SIP server (inbound calls to it stop reaching Convocore; confirm with the user first). Outbound calls from a SIP number go through start_outbound_call with from = the number.',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'assign', 'detach', 'remove'] },
        phoneId: { ...phoneIdProperty, description: `${phoneIdProperty.description} For assign, detach and remove.` },
        phoneNumber: { type: 'string', description: 'For add: the number in E.164, e.g. +4723506892.' },
        trunkId: {
          type: 'string',
          description: 'For add: the SIP trunk (id or asteriskTrunkId from sip_numbers_read action=trunks).',
        },
        agentId: { type: 'string', description: 'For assign (required) and add (optional): the agent.' },
        mode: LightModeProperty,
      },
      required: ['action'],
    },
  },
];

export const sipNumbersModule: ToolModule = {
  tools: cautioned(tools, 'sip_numbers_write'),
  handlers: {
    sip_numbers_read: wrapHandler('sip_numbers_read', async (args) => {
      const v = ReadSchema.parse(args ?? {});
      const client = getActiveClient();
      if (v.action === 'get') {
        requireFor('get', v, 'phoneId');
        return applyLightMode(v.mode, await client.api('GET', `/sip/phones/${pathId(v.phoneId!)}`));
      }
      if (v.action === 'trunks') {
        return applyLightMode(v.mode, await listPublicTrunks(client));
      }
      // workspaceId is required by the route's schema but the API always uses the caller's workspace.
      const listed: any = await client.api('GET', '/sip/phones', {
        query: { workspaceId: 'me', asteriskTrunkId: v.trunkId },
      });
      const phones: any[] = Array.isArray(listed?.phones) ? listed.phones : [];
      const sip = phones
        .filter((p) => p?.phoneType === 'sip')
        .filter((p) => !v.agentId || p?.agentId === v.agentId)
        .map(({ accountSid: _a, authToken: _t, ...p }) => p);
      return applyLightMode(v.mode, { phones: sip, count: sip.length });
    }),
    sip_numbers_write: wrapHandler('sip_numbers_write', async (args) => {
      const v = WriteSchema.parse(args);
      const client = getActiveClient();
      switch (v.action) {
        case 'add':
          requireFor('add', v, 'phoneNumber', 'trunkId');
          return applyLightMode(
            v.mode,
            await client.api('POST', '/sip/phone-numbers', {
              body: {
                phoneNumber: v.phoneNumber,
                trunkId: v.trunkId,
                agentId: v.agentId || undefined,
              },
            })
          );
        case 'assign':
          requireFor('assign', v, 'phoneId', 'agentId');
          return applyLightMode(
            v.mode,
            await client.api('PUT', `/sip/phone-numbers/${pathId(v.phoneId!)}/agent`, { body: { agentId: v.agentId } })
          );
        case 'detach':
          requireFor('detach', v, 'phoneId');
          return applyLightMode(v.mode, await client.api('DELETE', `/sip/phone-numbers/${pathId(v.phoneId!)}/agent`));
        case 'remove':
          requireFor('remove', v, 'phoneId');
          return applyLightMode(v.mode, await client.api('DELETE', `/sip/phone-numbers/${pathId(v.phoneId!)}`));
      }
    }),
  },
};
