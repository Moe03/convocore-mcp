import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../dist/index.js';

// Clients cut server instructions at about 2000 characters.
const FILE_TOOLS = /\b(read_image|read_pdf|read_docx|read_spreadsheet|read_text_file|inspect_file|import_file_to_kb)\b/;

async function connect(options) {
  const server = createMcpServer(options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(b);
  return client;
}

async function guides(client) {
  const { tools } = await client.listTools();
  const topics = tools.find((t) => t.name === 'get_guide').inputSchema.properties.topic.enum;
  const texts = await Promise.all(
    topics.map(async (topic) => {
      const result = await client.callTool({ name: 'get_guide', arguments: { topic } });
      assert.ok(!result.isError, topic);
      return result.content[0].text;
    })
  );
  return { topics, text: texts.join('\n'), tools };
}

describe('server instructions and get_guide', () => {
  it('instructions fit in what clients keep', async () => {
    const client = await connect();
    assert.ok(client.getInstructions().length < 1900, `${client.getInstructions().length} characters`);
  });

  it('stdio serves every topic, including local files', async () => {
    const { topics, text } = await guides(await connect());
    assert.ok(topics.includes('files'));
    assert.match(text, /read_image/);
  });

  it('hosted never mentions file tools it does not have', async () => {
    const client = await connect({ hosted: true });
    const { topics, text, tools } = await guides(client);
    assert.ok(!topics.includes('files'));
    const search = await client.callTool({ name: 'search_mcp_tools', arguments: { query: 'read image file pricing', detail: 'schema' } });
    const names = JSON.parse(search.content[0].text).matches.map((m) => m.name);
    for (const name of names) assert.ok(tools.some((t) => t.name === name), `${name} is hidden on hosted`);
    assert.doesNotMatch(client.getInstructions() + text, FILE_TOOLS);
    assert.doesNotMatch(tools.map((t) => t.description).join('\n'), FILE_TOOLS);
  });
});
