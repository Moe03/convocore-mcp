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

const ReadSchema = z.object({
  action: z.enum(['list_dnc', 'list_callbacks']),
  agentId: z.string().min(1),
  campaignId: z.string().optional(),
  status: z.enum(['pending', 'dialing', 'done', 'cancelled', 'failed', 'skipped_dnc']).optional(),
  onlyThisAgent: z.boolean().optional(),
  mode: LightModeField,
});

const WriteSchema = z.object({
  action: z.enum(['add_dnc', 'remove_dnc', 'schedule_callback', 'reschedule_callback', 'cancel_callback']),
  agentId: z.string().min(1),
  phone: z.string().optional(),
  reason: z.string().optional(),
  localDateTime: z.string().optional(),
  timezone: z.string().optional(),
  campaignId: z.string().optional(),
  leadName: z.string().optional(),
  note: z.string().optional(),
  callbackId: z.string().optional(),
  mode: LightModeField,
});

const agentPath = (agentId: string) => `/agents/${encodeURIComponent(agentId)}`;

const tools: Tool[] = [
  {
    name: 'call_outcomes_read',
    description:
      "Read the Do Not Call list and scheduled callbacks. Actions: list_dnc (numbers never dialed; workspace-wide, onlyThisAgent=true narrows), list_callbacks (callbacks with time, lead and status pending/dialing/done/cancelled/failed/skipped_dnc; optional campaignId and status).",
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_dnc', 'list_callbacks'] },
        agentId: { type: 'string', description: 'Agent whose outbound calls these are.' },
        campaignId: { type: 'string', description: 'For list_callbacks.' },
        status: {
          type: 'string',
          enum: ['pending', 'dialing', 'done', 'cancelled', 'failed', 'skipped_dnc'],
          description: 'For list_callbacks: only this status.',
        },
        onlyThisAgent: { type: 'boolean', description: 'For list_dnc.' },
        mode: LightModeProperty,
      },
      required: ['action', 'agentId'],
    },
  },
  {
    name: 'call_outcomes_write',
    description:
      "Manage Do Not Call numbers and scheduled callbacks. Actions: add_dnc (phone, reason: blocks a number for every campaign and outbound call), remove_dnc (phone), schedule_callback (phone + localDateTime \"YYYY-MM-DDTHH:mm\" in the lead's local time; optional timezone (IANA), campaignId to use its prompt, leadName, note: the call is placed automatically at that time), reschedule_callback (callbackId + localDateTime and/or timezone/note), cancel_callback (callbackId). A Do Not Call number cannot get a callback.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add_dnc', 'remove_dnc', 'schedule_callback', 'reschedule_callback', 'cancel_callback'],
        },
        agentId: { type: 'string', description: 'Agent that places the calls.' },
        phone: { type: 'string', description: 'International format, e.g. +97333001122.' },
        reason: { type: 'string', description: 'For add_dnc.' },
        localDateTime: { type: 'string', description: 'YYYY-MM-DDTHH:mm in local time.' },
        timezone: { type: 'string', description: 'IANA timezone, e.g. Asia/Bahrain.' },
        campaignId: { type: 'string', description: "For schedule_callback: use this campaign's prompt." },
        leadName: { type: 'string', description: 'For schedule_callback: who is being called.' },
        note: { type: 'string', description: 'For schedule / reschedule: what the call is about.' },
        callbackId: { type: 'string', description: 'For reschedule_callback / cancel_callback.' },
        mode: LightModeProperty,
      },
      required: ['action', 'agentId'],
    },
  },
];

export const callOutcomesModule: ToolModule = {
  tools: cautioned(tools, 'call_outcomes_write'),
  handlers: {
    call_outcomes_read: wrapHandler('call_outcomes_read', async (args) => {
      const v = ReadSchema.parse(args);
      const client = getActiveClient();
      if (v.action === 'list_dnc') {
        return applyLightMode(
          v.mode,
          await client.api('GET', `${agentPath(v.agentId)}/do-not-call`, { query: { onlyThisAgent: v.onlyThisAgent } })
        );
      }
      return applyLightMode(
        v.mode,
        await client.api('GET', `${agentPath(v.agentId)}/callbacks`, {
          query: { campaignId: v.campaignId, status: v.status },
        })
      );
    }),
    call_outcomes_write: wrapHandler('call_outcomes_write', async (args) => {
      const v = WriteSchema.parse(args);
      const client = getActiveClient();
      switch (v.action) {
        case 'add_dnc':
          requireFor(v.action, v, 'phone');
          return client.api('POST', `${agentPath(v.agentId)}/do-not-call`, { body: { phone: v.phone, reason: v.reason } });
        case 'remove_dnc':
          requireFor(v.action, v, 'phone');
          return client.api('POST', `${agentPath(v.agentId)}/do-not-call/remove`, { body: { phone: v.phone } });
        case 'schedule_callback':
          requireFor(v.action, v, 'phone');
          requireFor(v.action, v, 'localDateTime');
          return client.api('POST', `${agentPath(v.agentId)}/callbacks`, {
            body: {
              phone: v.phone,
              localDateTime: v.localDateTime,
              timezone: v.timezone,
              campaignId: v.campaignId,
              leadName: v.leadName,
              note: v.note,
            },
          });
        case 'reschedule_callback':
          requireFor(v.action, v, 'callbackId');
          return client.api('PATCH', `${agentPath(v.agentId)}/callbacks/${encodeURIComponent(v.callbackId!)}`, {
            body: { localDateTime: v.localDateTime, timezone: v.timezone, note: v.note },
          });
        case 'cancel_callback':
          requireFor(v.action, v, 'callbackId');
          return client.api('PATCH', `${agentPath(v.agentId)}/callbacks/${encodeURIComponent(v.callbackId!)}`, {
            body: { cancel: true },
          });
      }
    }),
  },
};
