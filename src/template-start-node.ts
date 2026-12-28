import { DEFAULT_TEMPLATE_NODE_TOOL_IDS, mergeNodeToolsIds } from './builtin-system-tools.js';

/** Default chat model for every new agent. */
export const RECOMMENDED_CHAT_MODEL_ID = 'claude-haiku-4-5-20251001';
/** Cheaper backup only if Claude Haiku 4.5 is unavailable on the workspace plan. */
export const FALLBACK_CHAT_MODEL_ID = 'deepseek-ai/DeepSeek-V4-Flash';

const LEGACY_CHAT_MODEL_IDS = new Set([
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4.1-mini-2025-04-14',
  'gpt-4.1-2025-04-14',
  'zai-org/GLM-5',
  'glm-5',
]);

export function isLegacyChatModelId(modelId: string | undefined): boolean {
  if (!modelId) return true;
  const id = modelId.trim().toLowerCase();
  if (!id) return true;
  if (LEGACY_CHAT_MODEL_IDS.has(id) || LEGACY_CHAT_MODEL_IDS.has(modelId.trim())) return true;
  return id.includes('gpt-4o') || id.includes('glm-4') || id.includes('glm-5');
}

/**
 * How many KB chunks a turn may retrieve.
 * Convocore recommends 3–4; keep this at the low end so context stays small.
 */
export const PREFERRED_KB_MAX_CHUNKS = 3;
/**
 * Max characters per stored KB chunk (`vgOptions.maxChunkSize`).
 * Platform default is 1024; prefer a shorter chunk so retrieval stays focused.
 */
export const PREFERRED_KB_CHUNK_CHARS = 512;

/** OpenAPI nodes[].kb — enables automatic KB retrieval on the start node. */
export const DEFAULT_NODE_KB_CONFIG = {
  enabled: true,
  maxChunks: PREFERRED_KB_MAX_CHUNKS,
  maxQueries: 3,
  smartSearch: true,
  searchOnStart: true,
} as const;

/** Cap stored chunk size. A missing or oversized value is pulled down to the preferred size. */
export function applyPreferredKbChunkSize(agent: Record<string, unknown>): void {
  const existing =
    typeof agent.vgOptions === 'object' && agent.vgOptions !== null && !Array.isArray(agent.vgOptions)
      ? { ...(agent.vgOptions as Record<string, unknown>) }
      : {};
  const size = existing.maxChunkSize;
  if (typeof size !== 'number' || !Number.isFinite(size) || size > PREFERRED_KB_CHUNK_CHARS) {
    existing.maxChunkSize = PREFERRED_KB_CHUNK_CHARS;
  }
  agent.vgOptions = existing;
}

export const TEMPLATE_START_NODE_DEFAULTS = {
  id: '__start__',
  type: 'start',
  name: 'Start',
  description: 'Start node',
  instructions: '',
  llmConfig: {
    modelId: RECOMMENDED_CHAT_MODEL_ID,
    temperature: 0.5,
    maxTokens: 2024,
  },
  kb: { ...DEFAULT_NODE_KB_CONFIG },
  /** Built-in Convocore system tools (e.g. web-search) — not HTTP create_agent_tool. */
  toolsIds: [...DEFAULT_TEMPLATE_NODE_TOOL_IDS] as string[],
} as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Canvas nodes that never talk to a visitor, so none of them can be where a chat begins. */
const NOT_A_SPEAKING_NODE = new Set(['note', 'end', 'condition']);

function isSpeakingNode(node: unknown): node is Record<string, unknown> {
  if (!isPlainRecord(node) || NOT_A_SPEAKING_NODE.has(String(node.type))) return false;
  return !(isPlainRecord(node.conditionData) && node.conditionData.condition);
}

/**
 * The node a chat begins on, or -1 when no node can be: the one marked as start, else one named "Start", else the
 * first node with a prompt. Seven agents were saved with one unmarked node ("main") and could never answer.
 */
export function findStartNodeIndex(nodes: unknown[]): number {
  const rules: Array<(node: Record<string, unknown>) => boolean> = [
    (n) => n.id === TEMPLATE_START_NODE_DEFAULTS.id,
    (n) => n.type === 'start',
    (n) => isSpeakingNode(n) && typeof n.name === 'string' && n.name.trim().toLowerCase() === 'start',
    (n) => isSpeakingNode(n) && isNonEmptyString(n.instructions),
    isSpeakingNode,
  ];
  for (const rule of rules) {
    const index = nodes.findIndex((n) => isPlainRecord(n) && rule(n));
    if (index !== -1) return index;
  }
  return -1;
}

/**
 * The chat runtime begins on the node with id "__start__". An agent without one saved fine and then answered every
 * message with "Start node not found". Gives the start node that id and type, and moves every link to it.
 */
export function withCanonicalStartNodeId<T>(nodes: T): T {
  if (!Array.isArray(nodes)) return nodes;
  const START = TEMPLATE_START_NODE_DEFAULTS.id;
  const list = nodes as unknown[];
  const index = findStartNodeIndex(list);
  if (index === -1) return nodes;
  const oldId = (list[index] as Record<string, unknown>).id;
  if (oldId === START) return nodes;
  return list.map((n, i) => {
    if (!isPlainRecord(n)) return n;
    const next: Record<string, unknown> = i === index ? { ...n, id: START, type: 'start' } : { ...n };
    if (oldId && Array.isArray(n.childrenNodes)) {
      next.childrenNodes = n.childrenNodes.map((c) => (isPlainRecord(c) && c.nodeId === oldId ? { ...c, nodeId: START } : c));
    }
    return next;
  }) as T;
}

/**
 * A node graph the API accepts and the runtime can start. The API refuses the whole save when any node lacks id, name,
 * description, instructions or a model, so a missing one is filled in: the model comes from the start node.
 */
export function withRunnableNodes<T>(input: T): T {
  const nodes: unknown = withCanonicalStartNodeId(input);
  if (!Array.isArray(nodes)) return input;
  const start = nodes.find((n) => isPlainRecord(n) && n.id === TEMPLATE_START_NODE_DEFAULTS.id);
  const model = {
    ...TEMPLATE_START_NODE_DEFAULTS.llmConfig,
    ...(isPlainRecord(start?.llmConfig) ? start.llmConfig : {}),
  };
  const ids = new Set(nodes.map((n) => (isPlainRecord(n) ? n.id : undefined)));
  const newId = (index: number) => {
    let id = `node-${index}`;
    while (ids.has(id)) id += '-1';
    ids.add(id);
    return id;
  };
  return nodes.map((n, i) => {
    if (!isPlainRecord(n)) return n;
    const name = isNonEmptyString(n.name) ? n.name : `Node ${i + 1}`;
    const own = isPlainRecord(n.llmConfig) ? n.llmConfig : undefined;
    return {
      ...n,
      id: isNonEmptyString(n.id) ? n.id : newId(i),
      name,
      description: typeof n.description === 'string' ? n.description : name,
      instructions: typeof n.instructions === 'string' ? n.instructions : '',
      llmConfig: own
        ? { ...own, modelId: own.modelId ?? model.modelId, temperature: own.temperature ?? model.temperature }
        : { ...model },
    };
  }) as T;
}

export function normalizeTemplateStartNodeArray(
  input: unknown
): {
  nodes: unknown[];
  startNodeIndex: number;
  createdStartNode: boolean;
  patchedFields: string[];
} {
  const nodes = Array.isArray(input) ? [...input] : [];
  // An unmarked main node is used as the start: prepending an empty start node left its prompt unused.
  const startNodeIndex = findStartNodeIndex(nodes);
  const patchedFields: string[] = [];

  if (startNodeIndex === -1) {
    return {
      nodes: [
        {
          ...TEMPLATE_START_NODE_DEFAULTS,
          llmConfig: { ...TEMPLATE_START_NODE_DEFAULTS.llmConfig },
          kb: { ...TEMPLATE_START_NODE_DEFAULTS.kb },
          toolsIds: [...TEMPLATE_START_NODE_DEFAULTS.toolsIds],
        },
        ...nodes,
      ],
      startNodeIndex: 0,
      createdStartNode: true,
      patchedFields: [
        'id',
        'type',
        'name',
        'description',
        'instructions',
        'llmConfig.modelId',
        'llmConfig.temperature',
        'llmConfig.maxTokens',
        'kb.enabled',
        'kb.maxChunks',
        'toolsIds',
      ],
    };
  }

  const rawNode = nodes[startNodeIndex];
  const startNode = isPlainRecord(rawNode) ? { ...rawNode } : {};

  if (!isNonEmptyString(startNode.id)) {
    startNode.id = TEMPLATE_START_NODE_DEFAULTS.id;
    patchedFields.push('id');
  }

  if (startNode.type !== 'start') {
    startNode.type = 'start';
    patchedFields.push('type');
  }

  if (!isNonEmptyString(startNode.name)) {
    startNode.name = TEMPLATE_START_NODE_DEFAULTS.name;
    patchedFields.push('name');
  }

  if (!isNonEmptyString(startNode.description)) {
    startNode.description = TEMPLATE_START_NODE_DEFAULTS.description;
    patchedFields.push('description');
  }

  if (typeof startNode.instructions !== 'string') {
    startNode.instructions = TEMPLATE_START_NODE_DEFAULTS.instructions;
    patchedFields.push('instructions');
  }

  const llmConfig = isPlainRecord(startNode.llmConfig) ? { ...startNode.llmConfig } : {};
  if (!isPlainRecord(startNode.llmConfig)) {
    patchedFields.push('llmConfig');
  }

  if (!isNonEmptyString(llmConfig.modelId)) {
    llmConfig.modelId = TEMPLATE_START_NODE_DEFAULTS.llmConfig.modelId;
    patchedFields.push('llmConfig.modelId');
  }

  if (!isFiniteNumber(llmConfig.temperature)) {
    llmConfig.temperature = TEMPLATE_START_NODE_DEFAULTS.llmConfig.temperature;
    patchedFields.push('llmConfig.temperature');
  }

  if (!isFiniteNumber(llmConfig.maxTokens)) {
    llmConfig.maxTokens = TEMPLATE_START_NODE_DEFAULTS.llmConfig.maxTokens;
    patchedFields.push('llmConfig.maxTokens');
  }

  startNode.llmConfig = llmConfig;

  const kb = isPlainRecord(startNode.kb) ? { ...startNode.kb } : {};
  if (!isPlainRecord(startNode.kb)) {
    patchedFields.push('kb');
  }
  if (typeof kb.enabled !== 'boolean') {
    kb.enabled = DEFAULT_NODE_KB_CONFIG.enabled;
    patchedFields.push('kb.enabled');
  }
  if (!isFiniteNumber(kb.maxChunks)) {
    kb.maxChunks = DEFAULT_NODE_KB_CONFIG.maxChunks;
    patchedFields.push('kb.maxChunks');
  }
  if (!isFiniteNumber(kb.maxQueries)) {
    kb.maxQueries = DEFAULT_NODE_KB_CONFIG.maxQueries;
    patchedFields.push('kb.maxQueries');
  }
  if (typeof kb.smartSearch !== 'boolean') {
    kb.smartSearch = DEFAULT_NODE_KB_CONFIG.smartSearch;
    patchedFields.push('kb.smartSearch');
  }
  if (typeof kb.searchOnStart !== 'boolean') {
    kb.searchOnStart = DEFAULT_NODE_KB_CONFIG.searchOnStart;
    patchedFields.push('kb.searchOnStart');
  }
  startNode.kb = kb;

  const beforeTools = Array.isArray(startNode.toolsIds) ? [...(startNode.toolsIds as unknown[])] : [];
  const mergedTools = mergeNodeToolsIds(startNode.toolsIds, DEFAULT_TEMPLATE_NODE_TOOL_IDS);
  if (JSON.stringify(beforeTools) !== JSON.stringify(mergedTools)) {
    patchedFields.push('toolsIds');
  }
  startNode.toolsIds = mergedTools;

  nodes[startNodeIndex] = startNode;

  return {
    nodes,
    startNodeIndex,
    createdStartNode: false,
    patchedFields,
  };
}
