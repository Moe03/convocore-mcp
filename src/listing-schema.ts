/**
 * What tools/list sends. Directories cap the whole list (Claude Connectors Directory: 250 KB with the
 * listing text, 100 KB per tool, shallow nesting) and every client pays for it in context.
 *
 * Large nested parameters are listed as one object whose description spells out every field name, type,
 * enum and required marker. Nothing is removed: the call is still validated against the full zod schema,
 * and search_mcp_tools (detail=schema) returns the full JSON schema with every field description.
 * Limits are enforced by test/listing-size.test.mjs.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

type Schema = Record<string, any>;

/** Nested parameters up to this size stay as real JSON schema. */
const KEEP_NESTED_BYTES = 250;

/** A parameter that takes the same fields as another tool does not repeat a list longer than this. */
const MAX_REPEATED_FIELDS_BYTES = 600;

const FIELDS_LIST = /\s*Fields: ([A-Za-z_][\w$-]*(?:, [\w$-]+)*)\.?/;

function isNested(schema: Schema | undefined): boolean {
  if (!schema || typeof schema !== 'object') return false;
  return Boolean(
    schema.properties || isNested(schema.items) || isNested(schema.additionalProperties) || schema.anyOf?.some(isNested)
  );
}

/** TypeScript-like shape: `{ id*, mode: "a"|"b", steps: { name }[] }`. `*` = required, no type = string. */
export function shapeOf(schema: Schema): string {
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join('|');
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const variants: Schema[] | undefined = schema.anyOf ?? schema.oneOf;
  if (variants) return [...new Set(variants.map(shapeOf))].join(' | ');
  if (schema.type === 'array') {
    const item = schema.items ? shapeOf(schema.items) : 'any';
    return /[|]/.test(item) && !item.startsWith('{') ? `(${item})[]` : `${item}[]`;
  }
  if (schema.properties) {
    const required = new Set<string>(schema.required ?? []);
    const fields = Object.entries(schema.properties as Record<string, Schema>).map(
      ([key, value]) => {
        const name = `${key}${required.has(key) ? '*' : ''}`;
        const type = shapeOf(value);
        return type === 'string' ? name : `${name}: ${type}`;
      }
    );
    return `{ ${fields.join(', ')} }`;
  }
  if (schema.type === 'object') {
    // Depth-limited generated objects carry their field names in the description.
    const listed = FIELDS_LIST.exec(schema.description ?? '');
    if (listed) return `{ ${listed[1]} }`;
    if (schema.additionalProperties?.type) return `{ [key]: ${shapeOf(schema.additionalProperties)} }`;
    return 'object';
  }
  return Array.isArray(schema.type) ? schema.type.join('|') : (schema.type ?? 'any');
}

function listParameter(schema: Schema): Schema {
  const repeated = /same (?:fields )?as /i.test(schema.description ?? '') && FIELDS_LIST.exec(schema.description);
  if (repeated && repeated[0].length > MAX_REPEATED_FIELDS_BYTES) {
    return { ...schema, description: schema.description.replace(repeated[0], '') };
  }
  if (!isNested(schema) || Buffer.byteLength(JSON.stringify(schema)) <= KEEP_NESTED_BYTES) return schema;
  const intro = (schema.description ?? '').trim();
  const shape = shapeOf(schema);
  const description = `${intro}${intro ? ' ' : ''}Shape (${/\*[:, ]/.test(shape) ? '* = required, ' : ''}no type = string): ${shape}`;
  if (schema.type === 'array') {
    const itemType = schema.items?.type;
    return { type: 'array', items: itemType ? { type: itemType } : {}, description };
  }
  if (schema.type) return { type: schema.type, description };
  const variants: Schema[] = schema.anyOf ?? schema.oneOf ?? [];
  const types = [...new Set(variants.map((v) => v.type).filter(Boolean))];
  return { ...(types.length ? { anyOf: types.map((type) => ({ type })) } : {}), description };
}

/** Descriptions that only repeat the parameter name. */
const SELF_EXPLANATORY = new Set(['The agent ID', 'The conversation ID', 'The agent ID to list conversations for']);

function withoutFiller(schema: Schema): Schema {
  if (!SELF_EXPLANATORY.has(schema.description)) return schema;
  const { description: _filler, ...rest } = schema;
  return rest;
}

export function toListedTool(listed: Tool): Tool {
  // idempotentHint is optional and no client acts on it; title and the read/destructive/open-world hints stay.
  const { idempotentHint: _unused, ...annotations } = listed.annotations ?? {};
  const tool: Tool = { ...listed, annotations };
  const properties = tool.inputSchema.properties as Record<string, Schema> | undefined;
  if (!properties) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, withoutFiller(listParameter(value))])),
    },
  };
}
