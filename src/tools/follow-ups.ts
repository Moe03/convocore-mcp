import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import { type ToolModule, wrapHandler } from './helpers.js';

const CHANNELS = ['whatsapp', 'instagram', 'messenger', 'telegram'] as const;
const HHMM = /^\d{2}:\d{2}$/;

const StepSchema = z
  .object({
    delayMinutes: z.number().int().min(5).max(1380),
    mode: z.enum(['ai', 'fixed']).optional(),
    message: z.string().max(1000).optional(),
  })
  .strict();

const SettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    steps: z.array(StepSchema).min(1).max(3).optional(),
    instruction: z.string().max(2000).optional(),
    channels: z.array(z.enum(CHANNELS)).optional(),
    quietHours: z
      .object({
        enabled: z.boolean().optional(),
        start: z.string().regex(HHMM).optional(),
        end: z.string().regex(HHMM).optional(),
        timezone: z.string().optional(),
      })
      .strict()
      .optional(),
    stopIfHumanTookOver: z.boolean().optional(),
  })
  .strict();

const AgentSchema = z.object({ agentId: z.string().min(1) });
const UpdateSchema = z.object({ agentId: z.string().min(1), settings: SettingsSchema });
const PreviewSchema = z.object({
  agentId: z.string().min(1),
  convoId: z.string().min(1),
  stepIndex: z.number().int().min(0).max(2).optional(),
});
const ConvoSchema = z.object({ agentId: z.string().min(1), convoId: z.string().min(1) });

const agentOnly = { type: 'object' as const, properties: { agentId: { type: 'string' } }, required: ['agentId'] };
const convoProps = {
  agentId: { type: 'string' },
  convoId: { type: 'string', description: 'The conversation id (for WhatsApp, the customer chat id).' },
};

const tools: Tool[] = [
  {
    name: 'get_follow_ups',
    description:
      'Read the automatic follow-ups of a Convocore agent (preferred over get_whatsapp_follow_ups). When a customer stops replying, the agent writes to them by itself: the AI drafts each message from the agent prompt, the chat and a short instruction. Works on WhatsApp, Instagram, Messenger and Telegram. Returns the settings (off by default), the rules of each channel, and warnings for the user.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: agentOnly,
  },
  {
    name: 'update_follow_ups',
    description:
      'Change the automatic follow-ups of an agent (preferred over update_whatsapp_follow_ups). Turning it on (enabled=true) makes the agent message real customers, so it needs the workspace owner consenting; preview_follow_up shows the text before that. Only the fields sent are changed. 1 to 3 steps; delayMinutes counts from the customer\'s LAST message, 5 minutes to 23 hours (nothing is ever sent later than 23h50 after it, on any channel). Default steps: 60 and 1200 minutes. mode "ai" (default) writes the text at send time; "fixed" sends `message`. Only chats whose customer wrote after it was turned on are followed up. A customer reply, a human takeover or a stop request cancels it. Quiet hours use the workspace time zone, else UTC.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        settings: {
          type: 'object',
          additionalProperties: false,
          description: 'Only the fields to change.',
          properties: {
            enabled: { type: 'boolean', description: 'Off by default. true sends messages to real customers: ask the user first.' },
            steps: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              description: 'Up to 3 follow-ups, replaces the whole list.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  delayMinutes: { type: 'number', minimum: 5, maximum: 1380, description: "Minutes after the customer's last message." },
                  mode: { type: 'string', enum: ['ai', 'fixed'], description: 'ai = written by the AI at send time (default). fixed = send `message`.' },
                  message: { type: 'string', description: 'Text for mode "fixed", max 1000 characters.' },
                },
                required: ['delayMinutes'],
              },
            },
            instruction: { type: 'string', description: 'Short instruction for the AI, e.g. "Offer a free site visit". Max 2000 characters. It can never make the AI invent prices, offers or urgency.' },
            channels: { type: 'array', items: { type: 'string', enum: [...CHANNELS] }, description: 'Channels to follow up on.' },
            quietHours: {
              type: 'object',
              additionalProperties: false,
              description: 'No sends in this window; the message waits for the end of it, or is dropped if that would pass 23h50.',
              properties: {
                enabled: { type: 'boolean' },
                start: { type: 'string', description: 'HH:MM, default 22:00' },
                end: { type: 'string', description: 'HH:MM, default 09:00' },
                timezone: { type: 'string', description: 'IANA time zone, e.g. "Africa/Cairo". Default: the workspace time zone, else UTC.' },
              },
            },
            stopIfHumanTookOver: { type: 'boolean', description: 'Default true.' },
          },
        },
      },
      required: ['agentId', 'settings'],
    },
  },
  {
    name: 'preview_follow_up',
    description:
      'Show the follow-up the AI would write for one stored conversation, and whether it would be sent. Sends NOTHING and changes nothing, but uses a few credits for the AI call. Run it before turning follow-ups on. stepIndex is 0 for the first step (default).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: { ...convoProps, stepIndex: { type: 'number', minimum: 0, maximum: 2, description: 'Which step to preview, 0 to 2.' } },
      required: ['agentId', 'convoId'],
    },
  },
  {
    name: 'list_follow_up_activity',
    description:
      'Follow-up numbers for an agent: chats waiting, messages sent, customers who replied, reply rate, why others were skipped, and the latest 50 events.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: agentOnly,
  },
  {
    name: 'cancel_follow_up',
    description:
      'Cancel the pending follow-up of one conversation so nothing more is sent in that chat. Use list_follow_up_activity to see what is waiting. Messages already sent stay.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: 'object', properties: convoProps, required: ['agentId', 'convoId'] },
  },
];

export const followUpsModule: ToolModule = {
  tools,
  handlers: {
    get_follow_ups: wrapHandler('get_follow_ups', async (args) => {
      const v = AgentSchema.parse(args);
      return getActiveClient().getFollowUps(v.agentId);
    }),
    update_follow_ups: wrapHandler('update_follow_ups', async (args) => {
      const v = UpdateSchema.parse(args);
      return getActiveClient().setFollowUps(v.agentId, v.settings);
    }),
    preview_follow_up: wrapHandler('preview_follow_up', async (args) => {
      const v = PreviewSchema.parse(args);
      return getActiveClient().previewFollowUp(v.agentId, v.convoId, v.stepIndex);
    }),
    list_follow_up_activity: wrapHandler('list_follow_up_activity', async (args) => {
      const v = AgentSchema.parse(args);
      return getActiveClient().getFollowUpActivity(v.agentId);
    }),
    cancel_follow_up: wrapHandler('cancel_follow_up', async (args) => {
      const v = ConvoSchema.parse(args);
      return getActiveClient().cancelFollowUp(v.agentId, v.convoId);
    }),
  },
};
