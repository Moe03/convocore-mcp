/**
 * Write tools never drop input silently. zod strips keys it does not know, so a call like
 * update_agent({ proactiveMessage }) "succeeded" and changed nothing. parseStrict reports every
 * dropped key (at any depth) with the place it belongs.
 */
import { z } from 'zod';
import { AGENT_UPDATE_ALLOWED_KEYS } from './generated/zod-schemas.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Paths present in the raw arguments that the schema removed. */
function droppedPaths(raw: unknown, parsed: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(raw)) {
    return Array.isArray(parsed) ? raw.flatMap((v, i) => droppedPaths(v, parsed[i], [...path, i])) : [];
  }
  if (!isRecord(raw) || !isRecord(parsed)) return [];
  return Object.keys(raw).flatMap((key) => {
    if (raw[key] === undefined) return [];
    return key in parsed ? droppedPaths(raw[key], parsed[key], [...path, key]) : [[...path, key]];
  });
}

const NODE_HINTS: Record<string, string> = {
  prompt: 'instructions',
  systemPrompt: 'instructions',
  text: 'instructions',
  title: 'name',
  voicePrompt: 'voiceInstructions',
  model: 'llmConfig.modelId',
  modelId: 'llmConfig.modelId',
  temperature: 'llmConfig.temperature',
  maxTokens: 'llmConfig.maxTokens',
  tools: 'toolsIds',
  toolIds: 'toolsIds',
};

const NOT_IN_API = 'it cannot be changed through the API (dashboard only). Remove it.';

function topLevelHint(tool: string, key: string): string | undefined {
  const isUpdate = tool === 'update_agent';
  const isCreate = tool === 'create_agent' || tool === 'create_agent_from_template';
  if (tool === 'clone_agent') {
    if (['title', 'name', 'description', 'systemPrompt', 'theme', 'vg_initMessages'].includes(key)) {
      return `use overrides.${key === 'name' ? 'title' : key}`;
    }
    if (['kb', 'voiceConfig', 'uiEngineConfig'].includes(key)) return `use carryOver.${key}`;
    return undefined;
  }
  if (tool === 'import_agent' && key === 'fromAgentId') {
    return 'it made the API ignore agentTemplate. To copy an existing agent use clone_agent.';
  }
  if (tool === 'create_agent_tool' || tool === 'update_agent_tool') return `put it inside tool.${key}`;
  if (tool === 'create_agent_variable' || tool === 'update_agent_variable') return `put it inside variable.${key}`;
  if (!isUpdate && !isCreate) return undefined;

  if (key === 'name') return 'use title';
  if (key === 'prompt' || key === 'instructions') return 'use systemPrompt';
  if (key === 'vg_instructions' || key === 'vg_systemPrompt') return 'use systemPrompt';
  if (key === 'voicePrompt') return 'use nodes[0].voiceInstructions (or patch_agent_prompt target="voiceInstructions")';
  if (key === 'model' || key === 'modelId' || key === 'vg_defaultModel') {
    return isUpdate ? 'use modelId' : 'use nodes[0].llmConfig.modelId';
  }
  if (key === 'temperature' || key === 'maxTokens') return `use nodes[0].llmConfig.${key}`;
  if (key === 'tools' || key === 'toolsIds') return 'use nodes[].toolsIds (custom HTTP tools: create_agent_tool)';
  if (['disabled', 'light', 'enableVertex'].includes(key)) return NOT_IN_API;
  if (AGENT_UPDATE_ALLOWED_KEYS.includes(key)) return `put it in additionalConfig.${key}`;
  return undefined;
}

export function parseStrict<S extends z.ZodTypeAny>(schema: S, args: unknown, tool: string): z.output<S> {
  // `mode` (compact/full) is sent to many tools by habit and changes nothing on a write.
  const { mode: _mode, ...raw } = (isRecord(args) ? args : {}) as Record<string, unknown>;
  const result = schema.safeParse(raw);
  const source = result.success ? result.data : undefined;
  // On a failed parse, still report unknown top-level names next to the other problems.
  const shape = (schema as any)._def?.schema?.shape ?? (schema as any).shape ?? {};
  const dropped = source
    ? droppedPaths(raw, source)
    : Object.keys(raw).filter((k) => !(k in shape)).map((k) => [k]);
  if (result.success && dropped.length === 0) return result.data;

  const unknown: z.ZodIssue[] = dropped.map((path) => {
    const key = String(path[path.length - 1]);
    const inNode = path.includes('nodes') && path.length > 1;
    const hint = path.length === 1 ? topLevelHint(tool, key) : inNode && key === 'allowRemoveTools' ? 'put it next to agentId, not inside a node' : inNode ? NODE_HINTS[key] && `use ${NODE_HINTS[key]}` : undefined;
    const siblings = path.length === 1 ? ` Parameters: ${Object.keys(shape).join(', ')}.` : ` Fields: search_mcp_tools with query="${tool}", detail="schema".`;
    return {
      code: 'custom',
      path,
      message: `Unknown parameter "${key}" for ${tool}, nothing was saved - ${hint ?? `remove it or rename it.${siblings}`}`,
    };
  });
  // Unknown names first: they usually explain the "required" errors that follow.
  throw new z.ZodError([...unknown, ...(result.success ? [] : result.error.issues)]);
}

/** Exactly what this server and the API print instead of a secret. */
const MASKED_VALUE = /^(?:.{0,3}…)?\(hidden\)$|^\s*[•*]{6,}\s*(?:\(hidden[^)]*\))?$/;

/**
 * A masked value read back from a get_* tool must never overwrite the real secret.
 * Removes such fields and returns their paths so the caller can be told.
 */
export function stripMaskedValues<T>(input: T): { value: T; masked: string[] } {
  const masked: string[] = [];
  const walk = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}[${i}]`));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      const at = path ? `${path}.${key}` : key;
      if (typeof v === 'string' && MASKED_VALUE.test(v)) masked.push(at);
      else out[key] = walk(v, at);
    }
    return out;
  };
  return { value: walk(input, '') as T, masked };
}

/** Adds a note to a write result when masked values were left out. */
export function withMaskedNote(result: unknown, masked: string[]): unknown {
  if (masked.length === 0) return result;
  return {
    ...(isRecord(result) ? result : { result }),
    ignoredMaskedFields: masked,
    maskedNote: 'These held masked "(hidden)" values, so they were NOT sent and the stored values are unchanged. Send the real value to change one.',
  };
}
