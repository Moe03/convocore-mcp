import { ConvocoreApiRequestError, type ConvocoreClient } from './convocore-client.js';

type ExportInput = { agentId: string; convoId: string; format?: 'json' | 'csv'; flatten?: boolean };

/**
 * Chats that a visitor opened without typing are listed by list_conversations, but the export endpoint answers
 * 404 for them, exactly like for a wrong id. Tell the two apart: an existing chat is an empty export, not an error.
 */
export async function exportConversationOrEmpty(
  client: Pick<ConvocoreClient, 'exportConversation' | 'getConversation'>,
  { agentId, convoId, format, flatten }: ExportInput
): Promise<any> {
  try {
    return await client.exportConversation(agentId, convoId, format, flatten);
  } catch (error) {
    if (!(error instanceof ConvocoreApiRequestError) || error.status !== 404) throw error;
    const record = await client.getConversation(agentId, convoId).catch(() => null);
    if (!record?.data) throw error;
    return {
      success: true,
      message:
        'No transcript is available for this chat. Usually the visitor opened it and sent no message; a chat from the last seconds may not be stored yet.',
      data: { turns: [], conversation: record.data },
    };
  }
}
