import type { Tool } from '@modelcontextprotocol/sdk/types.js';

/** Contacts people or spends credits / money, and has no delete. */
const SENDS_OR_BILLS = new Set([
  'start_outbound_call',
  'send_sms',
  'contact_leads',
  'send_channel_message',
  'send_handoff_reminder',
  'test_agent_tool_request',
]);

/** Has actions of both kinds. */
const SENDS_OR_BILLS_AND_DELETES = new Set([
  'campaigns_write',
  'whatsapp_campaigns_write',
  'call_outcomes_write',
  'sms_numbers_write',
  'sip_trunks_write',
  'email_channel_write',
  'zoho_mail_write',
  'leads_write',
]);

/** The caution line for a tool: it only names what that tool can really do. */
export function cautionFor(toolName: string): string {
  const risk = SENDS_OR_BILLS.has(toolName)
    ? 'Real send or charge.'
    : SENDS_OR_BILLS_AND_DELETES.has(toolName)
      ? 'Can send, bill or delete permanently.'
      : 'Can be permanent.';
  return `${risk} Only when the user asked; confirm the target first.`;
}

/** Append the caution line to the named tools (the ones that delete data, contact people or cost money). */
export function cautioned(tools: Tool[], ...names: string[]): Tool[] {
  return tools.map((tool) =>
    names.includes(tool.name) ? { ...tool, description: `${tool.description} ${cautionFor(tool.name)}` } : tool
  );
}

/** JSON schema of the confirm flag required by bulk deletes. */
export const CONFIRM_PROPERTY = {
  type: 'boolean',
  description: 'Must be true for bulk deletes, after the user confirmed exactly what will be deleted.',
} as const;

export function requireConfirm(action: string, confirm: unknown): void {
  if (confirm !== true) {
    throw new Error(
      `action=${action} permanently deletes data: pass confirm=true after the user confirmed exactly what will be deleted.`
    );
  }
}
