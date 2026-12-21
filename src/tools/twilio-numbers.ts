/**
 * Twilio voice/SMS numbers: import, release, repair webhooks and assign for SMS
 * (/v3/utils/twilio/*). Numbers are read with get_agent_phone.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient, getActiveConfig } from '../request-context.js';
import { parseStrict } from '../strict-args.js';
import { cautioned, requireConfirm } from './caution.js';
import { wrapHandler, type ToolModule } from './helpers.js';
import { toJsonSchema } from './json-schema.js';

const NUMBER_REF = {
  phoneNumberSid: z
    .string()
    .min(1)
    .optional()
    .describe('Twilio SID of the number (PN...): the "sid" field from get_agent_phone. Required unless agentId is given.'),
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe('Agent the number is assigned to, used to look up its SID when phoneNumberSid is not given.'),
};

const CheckSchema = z.object(NUMBER_REF);

const ReleaseSchema = z.object({
  ...NUMBER_REF,
  confirm: z
    .boolean()
    .optional()
    .describe('Must be true, after the user confirmed exactly which number will be released.'),
});

const SyncSmsSchema = z.object({
  twilioNumberId: z.string().min(1).describe('The "id" field of the number record from get_agent_phone.'),
  agentId: z.string().min(1).describe('Agent that should send and receive SMS on this number.'),
});

const ImportSchema = z.object({
  twilioNumber: z.string().startsWith('+').min(10).describe('Number you own at Twilio, in E.164 format.'),
  twilioAccountSid: z.string().min(1).describe('Your Twilio Account SID (AC...).'),
  twilioAccountAuthToken: z.string().min(1).describe('Your Twilio auth token.'),
  twilioCallerId: z.string().min(1).describe('Caller ID to show on outbound calls from this number.'),
  agentId: z.string().optional().describe('Agent to assign the number to.'),
  capabilities: z
    .array(z.enum(['sms', 'voice']))
    .optional()
    .describe('What the number is used for. Default ["voice", "sms"].'),
});

const tools: Tool[] = [
  {
    name: 'import_twilio_number',
    description:
      'Import a Twilio SMS/voice number you already own into the workspace (uses your Twilio account credentials). ' +
      'This is NOT a WhatsApp Cloud API connection; do not use it for waNumbers/Meta WhatsApp.',
    inputSchema: toJsonSchema(ImportSchema) as Tool['inputSchema'],
  },
  {
    name: 'release_twilio_number',
    description:
      'Release (delete) a Twilio SMS/voice number from the workspace. This does not remove WhatsApp Cloud API waNumbers. ' +
      'Identify it with phoneNumberSid or agentId.',
    inputSchema: toJsonSchema(ReleaseSchema) as Tool['inputSchema'],
  },
  {
    name: 'check_twilio_number',
    description:
      'Repair / re-sync the Twilio SMS/voice webhooks of a number (useful when call or SMS routing breaks). ' +
      'Identify it with phoneNumberSid or agentId. This does not check WhatsApp Cloud API health.',
    inputSchema: toJsonSchema(CheckSchema) as Tool['inputSchema'],
  },
  {
    name: 'sync_sms_twilio_number',
    description:
      'Assign a Twilio number to an agent for SMS handling. SMS only; WhatsApp routing uses waNumbers and Meta Cloud API. ' +
      'Get the number record with get_agent_phone on the agent that has it now.',
    inputSchema: toJsonSchema(SyncSmsSchema) as Tool['inputSchema'],
  },
];

/** The API takes the workspace from the key and only requires the field to be present. */
const workspaceRef = () => getActiveConfig().workspaceId?.trim() || 'me';

async function numberSid(ref: { phoneNumberSid?: string; agentId?: string }): Promise<string> {
  if (ref.phoneNumberSid) return ref.phoneNumberSid;
  if (!ref.agentId) throw new Error('Pass phoneNumberSid, or agentId of the agent the number is assigned to.');
  const found: any = await getActiveClient().api('GET', `/agents/${encodeURIComponent(ref.agentId)}/phone`);
  const sid = (found?.twilioNumber ?? found?.data?.twilioNumber)?.sid;
  if (!sid) throw new Error(`Agent ${ref.agentId} has no Twilio number. Pass phoneNumberSid instead.`);
  return sid;
}

export const twilioNumbersModule: ToolModule = {
  tools: cautioned(tools, 'release_twilio_number'),
  handlers: {
    import_twilio_number: wrapHandler('import_twilio_number', async (args) => {
      const body = parseStrict(ImportSchema, args, 'import_twilio_number');
      return getActiveClient().api('POST', '/utils/import-twilio-number', { body });
    }),
    release_twilio_number: wrapHandler('release_twilio_number', async (args) => {
      const v = parseStrict(ReleaseSchema, args, 'release_twilio_number');
      requireConfirm('release_twilio_number', v.confirm);
      // isImportedNumber is required by the API but read from the stored record, not from here.
      return getActiveClient().api('POST', '/utils/twilio/release-number', {
        body: { workspaceId: workspaceRef(), phoneNumberSid: await numberSid(v), isImportedNumber: false },
      });
    }),
    check_twilio_number: wrapHandler('check_twilio_number', async (args) => {
      const v = parseStrict(CheckSchema, args, 'check_twilio_number');
      return getActiveClient().api('POST', '/utils/twilio/check-number', {
        body: { workspaceId: workspaceRef(), phoneNumberSid: await numberSid(v) },
      });
    }),
    sync_sms_twilio_number: wrapHandler('sync_sms_twilio_number', async (args) => {
      const body = parseStrict(SyncSmsSchema, args, 'sync_sms_twilio_number');
      return getActiveClient().api('POST', '/utils/twilio/sync-sms', { body });
    }),
  },
};
