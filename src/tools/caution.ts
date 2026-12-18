import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export const CAUTION = 'Permanent/billed. Only when the user asked; confirm the target first.';

/** Append the caution line to the named tools (the ones that delete data or cost money). */
export function cautioned(tools: Tool[], ...names: string[]): Tool[] {
  return tools.map((tool) =>
    names.includes(tool.name) ? { ...tool, description: `${tool.description} ${CAUTION}` } : tool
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
