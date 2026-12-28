/** Helpers for the outcome of one /interact turn. */
import type { InteractResult } from './types.js';

/** Text of the bot messages after the last human turn; debug and tool messages are skipped. */
export function lastBotText(turns: any[]): string {
  const texts: string[] = [];
  for (let i = turns.length - 1; i >= 0 && turns[i]?.from !== 'human'; i -= 1) {
    if (turns[i]?.from !== 'bot') continue;
    const messages = Array.isArray(turns[i].messages) ? turns[i].messages : [];
    texts.unshift(
      ...messages
        .filter((m: any) => (m?.item?.type ?? m?.type) === 'text' && !String(m?.type ?? '').startsWith('debug'))
        .map((m: any) => m?.item?.payload?.message)
        .filter((text: unknown): text is string => typeof text === 'string' && text.trim() !== '')
    );
  }
  return texts.join('\n\n');
}

/**
 * The API refuses a turn (unknown agent, credits used up, chat turned off) with one line of plain text and a closed
 * socket: no turns, no metadata, no normal close. Returns that reason, or null when the agent did answer.
 */
export function interactFailure(result: InteractResult, prompt?: string): string | null {
  if (result.timedOut || prompt?.startsWith('@')) return null;
  const crashed = /^error:/i.test(result.assistantText.trim());
  if (result.closeCode === 1000 && !crashed) return null;
  if (result.turns.length > 0 || result.metadata || result.uiEngineSnapshot || result.actions.length > 0) return null;
  const said = result.assistantText.trim();
  if (/start node not found/i.test(said)) {
    return 'The agent cannot answer anyone: its start node does not have the id "__start__". Any update_agent call with systemPrompt (the full prompt) repairs the id; then test again.';
  }
  return /^(workspace|agent) not found/i.test(said)
    ? 'Agent not found on this connection. Check the agentId with list_agents.'
    : `The agent did not answer: ${said || `the connection closed (code ${result.closeCode ?? 'unknown'})`}`;
}
