import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { maskAgentAndToolSecrets } from '../secret-mask.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import { parseStrict } from '../strict-args.js';
import { type ToolModule, wrapHandler } from './helpers.js';
import { cautioned } from './caution.js';
import { toJsonSchema } from './json-schema.js';

const CloneSchema = z.object({
  agentId: z.string(),
  overrides: z
    .object({
      title: z.string().optional(),
      description: z.string().optional(),
      systemPrompt: z.string().optional(),
      theme: z
        .object({
          primaryColor: z.string().optional(),
          themeType: z.enum(['light', 'dark']).optional(),
        })
        .optional(),
      vg_initMessages: z.array(z.string()).optional(),
    })
    .optional(),
  carryOver: z
    .object({
      kb: z.boolean().optional(),
      voiceConfig: z.boolean().optional(),
      uiEngineConfig: z.boolean().optional(),
    })
    .optional(),
});

const MESSAGE_TYPES = [
  'text',
  'choice',
  'cardV2',
  'carousel',
  'visual',
  'file',
  'VoiceNote',
  'Attachment',
  'Embed',
  'location',
  'jsx',
  'no-reply',
  'debug',
  'stealth',
] as const;

const ChannelMessageSchema = z
  .object({
    type: z.enum(MESSAGE_TYPES).describe('Default text.').optional(),
    item: z
      .object({
        type: z.string().describe('Defaults to the message type.').optional(),
        payload: z
          .object({
            message: z.string().describe('The text (required for type=text).').optional(),
            url: z.string().describe('Media or file URL.').optional(),
          })
          .passthrough()
          .describe('Content; the keys depend on the message type.')
          .optional(),
        time: z.number().describe('Unix seconds.').optional(),
      })
      .passthrough()
      .describe('The message content.')
      .optional(),
    sourceLabel: z.string().describe('Label stored on this message.').optional(),
  })
  .passthrough();

// Strict (here and on options): a misspelt dryRun must not send a real message.
const SendOptionsSchema = z
  .object({
    dryRun: z.boolean().describe('Return the send plan without delivering.').optional(),
    skipIfHumanHandoff: z.boolean().describe('Do not send while a human has taken over the chat.').optional(),
    whatsappPhoneNumberId: z.string().describe('Send from this WhatsApp number ID instead of the conversation\'s.').optional(),
  })
  .strict();

const SendSchema = z
  .object({
    agentId: z.string(),
    convoId: z.string(),
    message: z.string().min(1).optional(),
    messages: z.array(ChannelMessageSchema).min(1).optional(),
    sourceLabel: z.string().optional(),
    options: SendOptionsSchema.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.message && (!v.messages || v.messages.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide message or messages[]',
        path: ['message'],
      });
    }
  });

const tools: Tool[] = [
  {
    name: 'clone_agent',
    description:
      'Clone an existing Convocore agent with optional overrides and carryOver flags (kb, voiceConfig, uiEngineConfig). Never inherits branding or funnel recipients. Prefer this over manually recreating. Distinct from create_agent_from_template / import_agent.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Source agent to clone.' },
        overrides: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Name of the clone.' },
            description: { type: 'string', description: 'Description of the clone.' },
            systemPrompt: { type: 'string', description: 'Replaces the instructions.' },
            theme: {
              type: 'object',
              description: 'Widget look.',
              properties: {
                primaryColor: { type: 'string', description: 'Hex colour.' },
                themeType: { type: 'string', enum: ['light', 'dark'], description: 'Widget theme.' },
              },
            },
            vg_initMessages: { type: 'array', items: { type: 'string' }, description: 'Greeting messages.' },
          },
          description: 'Fields that differ from the source agent.',
        },
        carryOver: {
          type: 'object',
          description: 'What to copy from the source agent.',
          properties: {
            kb: { type: 'boolean', description: 'Copy the knowledge base. Default false.' },
            voiceConfig: { type: 'boolean', description: 'Copy voice settings. Default true.' },
            uiEngineConfig: { type: 'boolean', description: 'Copy UI engine settings. Default true.' },
          },
        },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'send_channel_message',
    description:
      'Push an agent-initiated message onto the conversation channel (WhatsApp, Messenger, Instagram, Telegram, SMS, Discord). Does NOT run the LLM — text is sent as-is. Subject to provider rules (e.g. Meta 24h window). Do NOT use update_conversation_messages for channel delivery (that only updates stored history).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent that owns the conversation.' },
        convoId: { type: 'string', description: 'Existing conversation id.' },
        message: {
          type: 'string',
          description: 'Plain text body (required unless messages is set).',
        },
        messages: {
          type: 'array',
          items: toJsonSchema(ChannelMessageSchema),
          description: 'Structured channel messages when not using message.',
        },
        sourceLabel: { type: 'string', description: 'Label stored on the messages. Default "api".' },
        options: { ...toJsonSchema(SendOptionsSchema), description: 'Delivery options.' },
      },
      required: ['agentId', 'convoId'],
    },
  },
];

export const cloneSendModule: ToolModule = {
  tools: cautioned(tools, 'send_channel_message'),
  handlers: {
    clone_agent: wrapHandler('clone_agent', async (args) => {
      const v = parseStrict(CloneSchema, args, 'clone_agent');
      const cloned = await getActiveClient().cloneAgent(v.agentId, {
        overrides: v.overrides,
        carryOver: v.carryOver,
      });
      return maskAgentAndToolSecrets(cloned);
    }),
    send_channel_message: wrapHandler('send_channel_message', async (args) => {
      const v = SendSchema.parse(args);
      return getActiveClient().sendChannelMessage(v.agentId, v.convoId, {
        message: v.message,
        messages: v.messages,
        sourceLabel: v.sourceLabel,
        options: v.options,
      });
    }),
  },
};
