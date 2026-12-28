/**
 * Clients send "true" for true, "20" for 20 and '["a"]' for ["a"]. The value is clear and the call was still
 * rejected, which cost the model a retry (update_agent allowRemoveTools, limits, node lists). Each argument is
 * brought to the type its tool advertises, and only when the text can mean nothing else. Text parameters are
 * never touched, and anything unclear is left for the normal validation to report. A page size above the tool's
 * maximum becomes the maximum: the answer says how to get the next page.
 */
type JsonSchema = {
  type?: unknown;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  maximum?: number;
};

const PAGE_SIZE_KEYS = new Set(['limit', 'pageSize']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function coerceValue(value: unknown, schema: JsonSchema | undefined): unknown {
  if (!schema) return value;
  const { type } = schema;

  if (typeof value === 'string') {
    const text = value.trim();
    if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : value;
    if (type === 'number' || type === 'integer') {
      if (!/^-?\d{1,15}(?:\.\d{1,10})?$/.test(text)) return value;
      return type === 'integer' && !Number.isInteger(Number(text)) ? value : Number(text);
    }
    if (type === 'array' || type === 'object') {
      const parsed = parseJson(text);
      const matches = type === 'array' ? Array.isArray(parsed) : isRecord(parsed);
      return matches ? coerceValue(parsed, schema) : value;
    }
    return value;
  }

  if (type === 'array' && Array.isArray(value) && schema.items) {
    return value.map((item) => coerceValue(item, schema.items));
  }
  if (type === 'object' && isRecord(value) && schema.properties) {
    const properties = schema.properties;
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => {
        if (!Object.hasOwn(properties, key)) return [key, v];
        const next = coerceValue(v, properties[key]);
        const { maximum } = properties[key];
        return [key, PAGE_SIZE_KEYS.has(key) && typeof next === 'number' && maximum !== undefined ? Math.min(next, maximum) : next];
      })
    );
  }
  return value;
}

export function coerceArgs<T>(args: T, inputSchema: unknown): T {
  return isRecord(args) ? (coerceValue(args, inputSchema as JsonSchema) as T) : args;
}

/** "action: Required" named no action, so the caller guessed. Says which ones the tool has. */
export function missingActionMessage(name: string, args: unknown, inputSchema: unknown): string | undefined {
  const schema = (isRecord(inputSchema) ? inputSchema : {}) as JsonSchema & { required?: string[] };
  const actions = (schema.properties?.action as { enum?: string[] } | undefined)?.enum;
  if (!actions || !schema.required?.includes('action')) return undefined;
  const given = isRecord(args) ? args.action : undefined;
  return given === undefined || given === null || given === ''
    ? `${name} needs an action. Use one of: ${actions.join(', ')}.`
    : undefined;
}
