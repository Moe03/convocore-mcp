import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, tools } from '../dist/index.js';
import { shapeOf, toListedTool } from '../dist/listing-schema.js';

/**
 * Claude Connectors Directory: the tool list and the listing text may take 250 KB together, one tool 100 KB, and
 * schemas "can't nest very deep" (no number is published). The limits here leave room for the listing text.
 * Over the limit? Shorten descriptions; large nested parameters are already collapsed by src/listing-schema.ts.
 */
const MAX_TOTAL_BYTES = 210_000;
const MAX_TOOL_BYTES = 20_000;
const MAX_SCHEMA_DEPTH = 6;

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const depth = (value) =>
  value && typeof value === 'object' ? 1 + Math.max(0, ...Object.values(value).map(depth)) : 0;

async function connect(options) {
  const server = createMcpServer(options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(b);
  return client;
}

/** Every field name of a schema at any depth, except inside values the caller names freely. */
function fieldNames(schema, out = new Set()) {
  if (!schema || typeof schema !== 'object') return out;
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    out.add(key);
    fieldNames(value, out);
  }
  fieldNames(schema.items, out);
  fieldNames(schema.additionalProperties, out);
  for (const variant of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) fieldNames(variant, out);
  return out;
}

describe('tools/list size (Connectors Directory)', () => {
  it('stays under the total, per-tool and nesting limits on the hosted server', async () => {
    const client = await connect({ hosted: true });
    const { tools: listed } = await client.listTools();
    await client.close();
    const total = bytes({ tools: listed });
    assert.ok(total <= MAX_TOTAL_BYTES, `tools/list is ${total} bytes, the limit is ${MAX_TOTAL_BYTES}`);
    for (const tool of listed) {
      assert.ok(bytes(tool) <= MAX_TOOL_BYTES, `${tool.name} is ${bytes(tool)} bytes`);
      assert.ok(depth(tool.inputSchema) <= MAX_SCHEMA_DEPTH, `${tool.name} nests ${depth(tool.inputSchema)} levels`);
    }
  });

  it('keeps every parameter, required flag and top-level enum, and names every nested field', () => {
    for (const tool of tools) {
      const listed = toListedTool(tool);
      const full = tool.inputSchema.properties ?? {};
      const short = listed.inputSchema.properties ?? {};
      assert.deepEqual(Object.keys(short), Object.keys(full), tool.name);
      assert.deepEqual(listed.inputSchema.required, tool.inputSchema.required, tool.name);
      for (const [name, schema] of Object.entries(full)) {
        if (schema.enum) assert.deepEqual(short[name].enum, schema.enum, `${tool.name}.${name}`);
        const text = JSON.stringify(short[name]);
        for (const field of fieldNames(schema)) {
          assert.ok(text.includes(field), `${tool.name}.${name}: nested field ${field} is not listed`);
        }
      }
    }
  });

  it('writes required fields, enums and lists into the shape', () => {
    const shape = shapeOf({
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        mode: { enum: ['a', 'b'] },
        steps: { type: 'array', items: { type: 'object', properties: { points: { type: 'number' } } } },
      },
    });
    assert.equal(shape, '{ id*, mode: "a"|"b", steps: { points: number }[] }');
  });

  it('search_mcp_tools detail=schema returns the full schema of a tool by its exact name', async () => {
    const client = await connect({ hosted: true });
    const result = await client.callTool({ name: 'search_mcp_tools', arguments: { query: 'update_agent', detail: 'schema' } });
    await client.close();
    const text = result.content[0].text;
    assert.ok(text.length > 30_000, `only ${text.length} characters`);
    assert.ok(!text.includes('"create_agent"'));
  });
});

/** Directory policy: "Tool descriptions contain no instructions about model behavior". State what a tool does instead. */
it('tool descriptions state facts and give the model no instructions', async () => {
  const instruction =
    /confirm (with the user|the target|first|the number)|only (call )?when the user asked|(tell|ask|asking) the user|the user first|do not invent|you (must|should)\b/i;
  const shouted = /\b(ALWAYS|NEVER|MUST|Do NOT)\b/;
  const { tools: listed } = await (await connect({ hosted: true })).listTools();
  const bad = listed.filter((tool) => instruction.test(tool.description ?? '') || shouted.test(tool.description ?? '')).map((tool) => tool.name);
  assert.deepEqual(bad, []);
});
