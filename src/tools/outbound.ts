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
} from './helpers.js';
import { cautioned } from './caution.js';
import { toJsonSchema } from './json-schema.js';
import { OutboundLeadSchema } from './lead-schemas.js';

const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/, 'Use E.164 format, e.g. +15551234567');

const str = (description: string) => z.string().describe(description).optional();
const bool = (description: string) => z.boolean().describe(description).optional();

const LeadInfoSchema = z
  .object({
    username: str('Name of the person.'),
    email: str('Email address.'),
    address: str('Postal address.'),
    company: str('Company name.'),
    notes: str('Anything else the agent should know.'),
  })
  .passthrough();

const CallOptionsSchema = z
  .object({
    overrideInitialPrompt: bool("Replace the agent's opening prompt for this call."),
    currentNode: str('Node id to start the call from.'),
    awaitListenUrl: bool('Wait for the live-listen URL before starting.'),
  })
  .passthrough();

// Strict: a misspelt dryRun must not turn a preview into a billed SMS.
const SmsOptionsSchema = z
  .object({
    dryRun: bool('Validate and return the send plan without sending.'),
    createConvo: bool('Create or update the SMS conversation. Default true.'),
    persistToConvo: bool('Store the message on the conversation. Default true.'),
    skipIfHumanHandoff: bool('Do not send while a human has taken over the chat.'),
    splitLongMessages: bool('Split messages over 1600 characters.'),
    sendViaEdge: bool('Send through the edge sender so transcripts stay consistent.'),
    disableRecordHistory: bool('sendMode=agent: do not save the agent turn.'),
    initialPrompt: str('sendMode=agent: prompt for the agent writing the text.'),
    statusCallbackUrl: str('Twilio delivery status callback URL.'),
    messagingServiceSid: str('Twilio Messaging Service SID (own Twilio account only).'),
    validityPeriod: z.number().int().min(1).max(14400).describe('Seconds Twilio may keep trying (own account only).').optional(),
    provideFeedback: bool('Ask Twilio for delivery feedback (own account only).'),
    smartEncoded: bool('Twilio smart encoding.'),
  })
  .strict();

const CallSchema = z.object({
  agentId: z.string().min(1),
  to: E164,
  from: E164.optional(),
  campaignId: z.string().optional(),
  leadInfo: LeadInfoSchema.optional(),
  options: CallOptionsSchema.optional(),
  channel: z.enum(['phone', 'whatsapp']).optional(),
  requestPermission: z.boolean().optional(),
  permissionMessage: z.string().max(1024).optional(),
  mode: LightModeField,
});

const SmsSchema = z.object({
  agentId: z.string().min(1),
  to: E164,
  message: z.string().optional(),
  sendMode: z.enum(['direct', 'agent']).optional(),
  from: E164.optional(),
  mediaUrls: z.array(z.string().url()).max(10).optional(),
  campaignId: z.string().optional(),
  convoId: z.string().optional(),
  leadInfo: LeadInfoSchema.optional(),
  options: SmsOptionsSchema.optional(),
  mode: LightModeField,
});

const LeadsSchema = z.object({
  channel: z.enum(['call', 'sms']),
  agentId: z.string().min(1),
  leads: z.array(OutboundLeadSchema).min(1).max(500),
  message: z.string().optional(),
  sendMode: z.enum(['direct', 'agent']).optional(),
  from: E164.optional(),
  campaignId: z.string().optional(),
  contactMethodsPriority: z.array(z.string()).optional(),
  options: SmsOptionsSchema.optional(),
  mode: LightModeField,
});

const PhoneSchema = z.object({ agentId: z.string().min(1), mode: LightModeField });

// These place real calls / send real messages and bill the workspace: not idempotent, and a sent
// message or placed call cannot be taken back, so they are destructive.
const OUTBOUND_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const leadInfoProperty = {
  ...toJsonSchema(LeadInfoSchema),
  description: 'Optional details about the person the agent can use to personalize (other keys are passed through).',
};

const tools: Tool[] = [
  {
    name: 'get_agent_phone',
    description:
      'Get the phone number(s) assigned to an agent for voice calls. Check this before start_outbound_call — an agent without a number cannot call.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: { agentId: { type: 'string', description: 'The agent.' }, mode: LightModeProperty },
      required: ['agentId'],
    },
  },
  {
    name: 'start_outbound_call',
    description:
      'Place a REAL outbound call now: the agent calls the "to" number and talks to whoever answers. Bills voice minutes. Confirm the number with the user first. channel=phone (default) is a normal phone call from the agent\'s assigned number. channel=whatsapp is a WhatsApp voice call from one of the agent\'s WhatsApp numbers (it needs voice calling switched on, see whatsapp_numbers_write set_voice_calling). WhatsApp only lets a business call someone who has allowed it: if they have not, they are sent a permission prompt in the chat and NO call is placed (the result status is "permission_requested"; call again once they accept). WhatsApp allows 1 permission prompt per customer per 24 hours and 2 per 7 days, and the prompt only works within 24 hours of the customer last messaging the number. For many leads at once use contact_leads or a campaign (campaigns_write).',
    annotations: OUTBOUND_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'The agent that calls or writes.' },
        to: { type: 'string', description: 'Number to call, E.164 (e.g. +15551234567).' },
        from: {
          type: 'string',
          description:
            "Optional: one of the agent's numbers (a phone number for channel=phone, a WhatsApp number for channel=whatsapp), in E.164 with a leading +. Defaults to the agent's primary number.",
        },
        campaignId: { type: 'string', description: 'Optional: attribute the call to a campaign.' },
        leadInfo: leadInfoProperty,
        options: { ...toJsonSchema(CallOptionsSchema), description: 'Optional per-call agent overrides.' },
        channel: {
          type: 'string',
          enum: ['phone', 'whatsapp'],
          description:
            'How to place the call. phone (default): a normal phone call. whatsapp: a WhatsApp voice call; the customer must have allowed calls from your business, otherwise they get a permission prompt and no call is placed.',
        },
        requestPermission: {
          type: 'boolean',
          description:
            'channel=whatsapp only. When the customer has not allowed calls yet, send them the permission prompt in the chat (default true). false sends nothing and returns status "no_permission".',
        },
        permissionMessage: {
          type: 'string',
          description:
            'channel=whatsapp only. Text of the permission prompt the customer sees, for example "May we call you about your booking?" (max 1024 characters). A default message is used when empty.',
        },
        mode: LightModeProperty,
      },
      required: ['agentId', 'to'],
    },
  },
  {
    name: 'send_sms',
    description:
      "Send a REAL SMS from the agent's connected SMS number. sendMode=direct (default) sends message as written; sendMode=agent lets the agent write the text (message is then optional). mediaUrls sends MMS. Bills the workspace. For WhatsApp / Messenger / Instagram replies use send_channel_message instead.",
    annotations: OUTBOUND_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'The agent that calls or writes.' },
        to: { type: 'string', description: 'Recipient, E.164.' },
        message: { type: 'string', description: 'Text to send. Required for sendMode=direct.' },
        sendMode: { type: 'string', enum: ['direct', 'agent'], description: 'direct (default) or agent.' },
        from: { type: 'string', description: "Optional: a specific connected number. Defaults to the agent's primary SMS number." },
        mediaUrls: { type: 'array', items: { type: 'string' }, description: 'Up to 10 MMS media URLs.' },
        campaignId: { type: 'string', description: 'Optional: attribute the SMS to a campaign.' },
        convoId: { type: 'string', description: 'Optional custom conversation id. Defaults to the recipient digits.' },
        leadInfo: leadInfoProperty,
        options: { ...toJsonSchema(SmsOptionsSchema), description: 'Optional delivery options.' },
        mode: LightModeProperty,
      },
      required: ['agentId', 'to'],
    },
  },
  {
    name: 'contact_leads',
    description:
      'Call or text a LIST of leads in one go (real calls / real SMS, billed). channel=call queues an outbound call to each lead; channel=sms sends each lead a message (message required unless sendMode=agent). leads are lead objects from leads_read (they must carry a phone, e.g. userPhone). Max 500 per call. Confirm the audience with the user first. For scheduled, throttled dialing use a campaign (campaigns_write).',
    annotations: OUTBOUND_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', enum: ['call', 'sms'], description: 'Call or text the leads.' },
        agentId: { type: 'string', description: 'The agent that calls or writes.' },
        leads: {
          type: 'array',
          items: toJsonSchema(OutboundLeadSchema),
          description: 'Up to 500 leads, each with userPhone (E.164).',
        },
        message: { type: 'string', description: 'For channel=sms.' },
        sendMode: { type: 'string', enum: ['direct', 'agent'], description: 'For channel=sms.' },
        from: { type: 'string', description: 'For channel=sms: specific sender number.' },
        campaignId: { type: 'string', description: 'For channel=sms: attribute the messages to a campaign.' },
        contactMethodsPriority: {
          type: 'array',
          items: { type: 'string' },
          description: 'For channel=sms: lead fields to read the phone from, in order. Default ["userPhone", "phone", "userID"].',
        },
        options: { ...toJsonSchema(SmsOptionsSchema), description: 'For channel=sms: delivery options.' },
        mode: LightModeProperty,
      },
      required: ['channel', 'agentId', 'leads'],
    },
  },
];

const DEFAULT_PHONE_FIELDS = ['userPhone', 'phone', 'userID'];

export const outboundModule: ToolModule = {
  tools: cautioned(tools, 'start_outbound_call', 'send_sms', 'contact_leads'),
  handlers: {
    get_agent_phone: wrapHandler('get_agent_phone', async (args) => {
      const v = PhoneSchema.parse(args);
      return applyLightMode(
        v.mode,
        await getActiveClient().api('GET', `/agents/${encodeURIComponent(v.agentId)}/phone`)
      );
    }),
    start_outbound_call: wrapHandler('start_outbound_call', async (args) => {
      const { mode, ...body } = CallSchema.parse(args);
      return applyLightMode(mode, await getActiveClient().api('POST', '/calls', { body }));
    }),
    send_sms: wrapHandler('send_sms', async (args) => {
      const { mode, sendMode, ...rest } = SmsSchema.parse(args);
      if ((sendMode ?? 'direct') === 'direct') requireFor('send_sms (sendMode=direct)', rest, 'message');
      return applyLightMode(
        mode,
        await getActiveClient().api('POST', '/sms', { body: { ...rest, mode: sendMode ?? 'direct' } })
      );
    }),
    contact_leads: wrapHandler('contact_leads', async (args) => {
      const v = LeadsSchema.parse(args);
      const client = getActiveClient();
      const priority = v.contactMethodsPriority?.length ? v.contactMethodsPriority : DEFAULT_PHONE_FIELDS;
      if (v.channel === 'call') {
        // The call endpoint only dials userPhone / userID, so carry "phone" over.
        const leads = v.leads.map((lead) =>
          !lead.userPhone && !lead.userID?.startsWith('+') && lead.phone ? { ...lead, userPhone: lead.phone } : lead
        );
        if (!leads.some((lead) => lead.userPhone?.startsWith('+') || lead.userID?.startsWith('+'))) {
          throw new Error('No lead has a userPhone in E.164 format (starting with +), so nothing would be called.');
        }
        return applyLightMode(
          v.mode,
          await client.api('POST', '/callLeads', {
            body: {
              agentId: v.agentId,
              leads,
              leadsPerCampaign: leads.length,
              // (sic) the API field is spelled this way.
              contactMethodsPriorty: priority,
            },
          })
        );
      }
      if ((v.sendMode ?? 'direct') === 'direct') requireFor('contact_leads (sms, sendMode=direct)', v, 'message');
      return applyLightMode(
        v.mode,
        await client.api('POST', '/smsLeads', {
          body: {
            agentId: v.agentId,
            leads: v.leads,
            message: v.message,
            mode: v.sendMode ?? 'direct',
            from: v.from,
            campaignId: v.campaignId,
            options: v.options,
            contactMethodsPriority: priority,
          },
        })
      );
    }),
  },
};
