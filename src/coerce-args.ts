/**
 * Clients send "true" for true, "20" for 20 and '["a"]' for ["a"]. The value is clear and the call was still
 * rejected, which cost the model a retry (update_agent allowRemoveTools, limits, node lists). Each argument is
 * brought to the type its tool advertises, and only when the text can mean nothing else. Text parameters are
 * never touched, and anything unclear is left for the normal validation to report.
 */
type JsonSchema = {
  type?: unknown;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
};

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
      Object.entries(value).map(([key, v]) => [key, Object.hasOwn(properties, key) ? coerceValue(v, properties[key]) : v])
    );
  }
  return value;
}

export function coerceArgs<T>(args: T, inputSchema: unknown): T {
  return isRecord(args) ? (coerceValue(args, inputSchema as JsonSchema) as T) : args;
}
