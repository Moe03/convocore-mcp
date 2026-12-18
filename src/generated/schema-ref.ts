import { ZOD_SCHEMAS, type ZodSchemaKey } from './zod-schemas.js';

const UNDOCUMENTED_FIELDS: Record<string, { type: 'object'; description: string; properties: Record<string, unknown> }> = {
  vg_kb_llm: {
    type: 'object',
    description: 'Send only the fields to change.',
    properties: {
      searchMethod: { type: 'string', enum: ['smart', 'simple'], description: 'How knowledge base search queries are made.' },
      searchPrompt: { type: 'string', description: 'Instructions for the model that writes search queries.' },
      modelId: { type: 'string', description: 'Chat model used for knowledge base search.' },
      temprature: { type: 'number', description: 'Temperature of that model (the API spells it "temprature").' },
      maxTokens: { type: 'number', description: 'Max output tokens of that model.' },
    },
  },
  topicsConfig: {
    type: 'object',
    description: 'Conversation topic analytics. Read the current value with get_agent and send it back with your changes.',
    properties: {
      version: { type: 'number', description: 'Config version, normally 1.' },
      settings: {
        type: 'object',
        description: 'Topic classification switches.',
        properties: {
          enabled: { type: 'boolean', description: 'Classify conversations into topics.' },
          showJourneyOnMap: { type: 'boolean', description: 'Show the journey on the topic map.' },
          classifierVersion: { type: 'number', description: 'Classifier version, normally 1.' },
        },
      },
      topics: {
        type: 'array',
        description: 'The full topic list (replaces the stored list).',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Stable topic id.' },
            label: { type: 'string', description: 'Topic name.' },
            description: { type: 'string', description: 'What belongs in this topic.' },
            parentIds: { type: 'array', items: { type: 'string' }, description: 'Parent topic ids.' },
            order: { type: 'number', description: 'Sort order.' },
            position: {
              type: 'object',
              description: 'Position on the topic map.',
              properties: { x: { type: 'number', description: 'X.' }, y: { type: 'number', description: 'Y.' } },
            },
            color: { type: 'string', description: 'Topic colour.' },
          },
          required: ['id', 'label', 'order', 'position'],
        },
      },
    },
  },
};

/**
 * A tool parameter schema generated from the main zod schemas (see scripts/sync-zod-schemas.mjs).
 * Returns a fresh copy so tools can add their own top-level description.
 */
export function zodSchema(key: ZodSchemaKey): Record<string, unknown> {
  const schema = ZOD_SCHEMAS[key];
  if (!schema) throw new Error(`Unknown generated schema: ${String(key)}. Run pnpm sync:schemas.`);
  const copy = JSON.parse(JSON.stringify(schema));
  for (const [name, fallback] of Object.entries(UNDOCUMENTED_FIELDS)) {
    const field = copy.properties?.[name];
    // Published with no properties + additionalProperties:false, nothing could ever be sent.
    // Applies only while the backend zod has no descriptions for the sub-fields.
    if (field && Object.keys(field.properties ?? {}).length === 0) {
      copy.properties[name] = { ...fallback, description: `${field.description ?? ''} ${fallback.description}`.trim() };
    }
  }
  return copy;
}

/**
 * Compact stand-in for a big generated schema: the field names (and nothing else), for tools that accept the same
 * fields as another tool. Keeps the tool list small while the model still knows every valid name.
 */
export function zodFieldSummary(key: ZodSchemaKey, fullSchemaLocation: string): Record<string, unknown> {
  const schema = ZOD_SCHEMAS[key] as { properties?: Record<string, unknown> };
  const names = Object.keys(schema?.properties ?? {});
  return {
    type: 'object',
    description: `Same fields as ${fullSchemaLocation}. Fields: ${names.join(', ')}.`,
  };
}
