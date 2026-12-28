import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import { startNodeIndex } from '../merge-agent-nodes.js';
import { maskAgentAndToolSecrets } from '../secret-mask.js';
import { parseStrict, stripMaskedValues, withMaskedNote } from '../strict-args.js';
import { unwrapAgentRecord } from '../text-patch.js';
import { type ToolModule, wrapHandler } from './helpers.js';
import { cautioned } from './caution.js';

const HttpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const StringList = z.union([z.string(), z.array(z.string())]).nullable().optional();

const ToolField = z.object({
  id: z.string().optional(),
  key: z.string().optional(),
  type: z.enum(['string', 'number', 'boolean', 'system']).optional(),
  in: z.enum(['input', 'query', 'body', 'header', 'path']).optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  value: z.unknown().optional(),
  defaultValue: z.unknown().optional(),
  reusable: z.boolean().optional(),
  isEnv: z.boolean().optional(),
  isSecret: z.boolean().nullable().optional(),
  isSystem: z.boolean().optional(),
  isGlobal: z.boolean().optional(),
});

const HttpRequest = z.object({
  enabled: z.boolean().optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).optional(),
  url: z.string().optional(),
  // null removes one header / query entry on update_agent_tool.
  headers: z.record(z.string().nullable()).optional(),
  query: z.record(z.string().nullable()).optional(),
  bodyType: z.enum(['json', 'form-data', 'urlencoded', 'raw', 'none']).optional(),
  bodyTemplate: z.unknown().optional(),
  bodyTemplateMode: z.enum(['merge', 'exact']).optional(),
  responsePath: z.string().optional(),
  timeoutMs: z.number().optional(),
});

const AgentToolBody = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  method: HttpMethod.optional(),
  serverUrl: z.string().optional(),
  serverUrlSecret: z.string().optional(),
  requestHeaders: z.record(z.string()).optional(),
  disabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  isGlobal: z.boolean().optional(),
  isVapiTool: z.boolean().optional(),
  vapiId: z.string().optional(),
  toolsSettings: z.unknown().optional(),
  fields: z.array(ToolField).optional(),
  variablesIds: z.array(z.string()).optional(),
  httpRequest: HttpRequest.optional(),
  codeExecution: z
    .object({
      enabled: z.boolean().optional(),
      code: z.string().optional(),
      outputVariablesIds: z.array(z.string()).optional(),
      paths: z.array(z.string()).optional(),
      strictContract: z.boolean().optional(),
    })
    .optional(),
  channels: z.array(z.string()).optional(),
});

/** Built-in tools (human-handoff, google-calendar, ...) take a few extra fields on update. */
const AgentToolPatch = AgentToolBody.extend({
  enabled: z.boolean().optional(),
  backchannellingPhrases: z.array(z.string()).optional(),
  notifyEmails: StringList,
  includeWorkspaceEmails: z.boolean().nullable().optional(),
  notifyWhatsappNumbers: StringList,
});

const str = (description: string) => ({ type: 'string', description });
const bool = (description: string) => ({ type: 'boolean', description });
const strList = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const strMap = (description: string) => ({ type: 'object', additionalProperties: { type: ['string', 'null'] }, description });
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const TOOL_PROPERTIES = {
  name: str('Tool name the model sees. Required on create.'),
  description: str('When and how the model should call it. Required on create.'),
  method: { type: 'string', enum: METHODS, description: 'HTTP method of a simple tool (default POST).' },
  serverUrl: str('URL of a simple tool.'),
  serverUrlSecret: str('Sent as the Bearer token.'),
  requestHeaders: strMap('Static headers sent on every call.'),
  variablesIds: strList('Ids of existing agent variables the model fills (create_agent_variable).'),
  fields: {
    type: 'array',
    description: 'Inline inputs (alternative to variablesIds).',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: str('Existing field id.'),
        key: str('Argument name (NOT "name"). Required on create.'),
        type: { type: 'string', enum: ['string', 'number', 'boolean', 'system'], description: 'Value type.' },
        in: { type: 'string', enum: ['input', 'query', 'body', 'header', 'path'], description: 'Where it is sent.' },
        description: str('What the model should put here.'),
        required: bool('The model must provide it.'),
        value: { description: 'Current value.' },
        defaultValue: { description: 'Sent when the model does not fill it.' },
        reusable: bool('Can be used by several tools.'),
        isEnv: bool('Fixed config / secret.'),
        isSecret: { type: ['boolean', 'null'], description: 'Never shown to the model.' },
        isSystem: bool('System variable.'),
        isGlobal: bool('Available everywhere in the agent.'),
      },
    },
  },
  httpRequest: {
    type: 'object',
    description: 'Exact HTTP request. Reference variables as {{var:VARIABLE_ID}}.',
    additionalProperties: false,
    properties: {
      enabled: bool('true to send this request instead of the platform envelope.'),
      method: { type: 'string', enum: [...METHODS, 'HEAD', 'OPTIONS'], description: 'Default GET.' },
      url: str('Request URL; may contain {paramKey} for path fields.'),
      headers: strMap('Request headers. On update, merged with the saved ones; null removes one.'),
      query: strMap('Query parameters. On update, merged with the saved ones; null removes one.'),
      bodyType: { type: 'string', enum: ['json', 'form-data', 'urlencoded', 'raw', 'none'], description: 'Body encoding.' },
      bodyTemplate: { description: 'Static body (object or string). On update, objects are merged key by key; null removes a key.' },
      bodyTemplateMode: { type: 'string', enum: ['merge', 'exact'], description: 'exact keeps configured body values.' },
      responsePath: str('Dot path to trim the response, e.g. data.items.'),
      timeoutMs: { type: 'number', description: 'Default 60000.' },
    },
  },
  codeExecution: {
    type: 'object',
    description: 'Run sandboxed JavaScript instead of an HTTP call.',
    additionalProperties: false,
    properties: {
      enabled: bool('true to run the code.'),
      code: str('JavaScript exporting main(args).'),
      outputVariablesIds: strList('Variables the code may write.'),
      paths: strList('Allowed return.next.path values.'),
      strictContract: bool('Strict input / output validation.'),
    },
  },
  channels: strList('Channels the tool is available on.'),
  toolsSettings: { description: 'Tool-specific settings.' },
  disabled: bool('Disabled tools are not offered to the model.'),
  isDefault: bool('Default tool of the agent.'),
  isGlobal: bool('Available to all nodes.'),
  isVapiTool: bool('VAPI tool.'),
  vapiId: str('VAPI id.'),
};

const BUILTIN_ONLY_PROPERTIES = {
  enabled: bool('Built-in tools only (custom tools use disabled).'),
  backchannellingPhrases: strList('Built-in tools only: filler phrases said while it runs.'),
  notifyEmails: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'human-handoff only: emails to notify.' },
  includeWorkspaceEmails: bool('human-handoff only: also email workspace members.'),
  notifyWhatsappNumbers: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'human-handoff only: WhatsApp alert numbers.' },
};

const ListSchema = z.object({ agentId: z.string() });
const GetSchema = z.object({ toolId: z.string() });
const CreateSchema = z.object({
  agentId: z.string(),
  tool: AgentToolBody,
  attachToStartNode: z.boolean().optional().default(true),
});

/**
 * A saved tool is only callable once its id is in a node's toolsIds. Creating it through
 * the API alone left it unattached, so the model could never call it.
 */
async function attachToolToStartNode(agentId: string, toolId: string) {
  const client = getActiveClient();
  const agent = unwrapAgentRecord(await client.getAgent(agentId));
  const nodes: Record<string, any>[] = Array.isArray(agent.nodes) ? agent.nodes : [];
  if (nodes.length === 0) {
    return { attached: false, reason: 'Agent has no start node to attach the tool to.' };
  }
  const index = startNodeIndex(nodes);
  const startNode = nodes[index];
  const current: string[] = Array.isArray(startNode.toolsIds) ? startNode.toolsIds : [];
  if (current.includes(toolId)) {
    return { attached: true, nodeId: startNode.id, toolsIds: current };
  }
  const toolsIds = [...current, toolId];
  // The API validates every node it receives (id, name, description, instructions, llmConfig), so send the
  // whole live graph; a partial node is rejected.
  await client.updateAgent(agentId, {
    agent: { nodes: nodes.map((node, i) => (i === index ? { ...node, toolsIds } : node)) },
  } as any);
  return { attached: true, nodeId: startNode.id, toolsIds };
}

/** Objects merge key by key, null removes a key, everything else replaces. */
function mergePatch(base: unknown, patch: unknown): unknown {
  const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!plain(patch)) return patch;
  const out: Record<string, unknown> = plain(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else if (value !== undefined) out[key] = mergePatch(out[key], value);
  }
  return out;
}

const UpdateSchema = z.object({
  toolId: z.string(),
  agentId: z.string().optional(),
  tool: AgentToolPatch,
});
const DeleteSchema = z.object({ toolId: z.string() });

const tools: Tool[] = [
  {
    name: 'list_agent_tools',
    description:
      "List the HTTP/API actions configured on a Convocore agent (what the agent itself can call while chatting with customers). Built-in tools such as web-search, which opens any public URL live, are not listed here: they are ids in a node's toolsIds. Returns the saved configuration and never calls the URLs. An action is active only when its id is in a node's toolsIds (see get_agent).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: { agentId: { type: 'string' } },
      required: ['agentId'],
    },
  },
  {
    name: 'get_agent_tool',
    description:
      'Get the saved configuration of one HTTP/API action on a Convocore agent by toolId: its fields, URL and method. Read-only: it never calls the URL.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: { toolId: { type: 'string' } },
      required: ['toolId'],
    },
  },
  {
    name: 'create_agent_tool',
    description:
      "Add an HTTP/API tool to a Convocore agent, for private APIs and actions. Reading public web pages (live prices, availability, Booking.com) is already covered by the built-in web-search tool: id web-search in the node's toolsIds, no key and no HTTP tool. Needs tool.name and tool.description. Inputs: tool.variablesIds (ids from create_agent_variable) or tool.fields[] with key (not \"name\"), type (string|number|boolean), in (body|query|header|path), description, required. Request: method + serverUrl, or an exact one with tool.httpRequest = { enabled: true, method, url, headers, query, bodyType: \"json\", bodyTemplate, bodyTemplateMode: \"exact\" }. Reference a variable with {{var:VARIABLE_ID}}; a value that is only that token keeps its number/boolean type. Secrets: store API keys as an environment variable (isEnv: true, value in defaultValue) and reference it with {{var:ID}}; it is never shown to the agent's model and does not belong in variablesIds. An unfilled optional input sends its defaultValue; an input with no value and no default blocks the call. The tool is attached to the start node unless attachToStartNode=false.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        tool: {
          type: 'object',
          description: 'The new tool. name and description are required.',
          properties: TOOL_PROPERTIES,
          required: ['name', 'description'],
          additionalProperties: false,
        },
        attachToStartNode: {
          type: 'boolean',
          description:
            "Default true: adds the tool to the start node. A tool in no node toolsIds is never offered to the model.",
        },
      },
      required: ['agentId', 'tool'],
    },
  },
  {
    name: 'update_agent_tool',
    description:
      "Change an agent tool by toolId, sending only the fields to change inside tool{}. For a built-in tool (human-handoff, google-calendar, web-search, ...) pass its id as toolId plus agentId. human-handoff takes notifyEmails, includeWorkspaceEmails and notifyWhatsappNumbers (international format, comma separated or a list; needs WhatsApp alerts on in the workspace settings).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        toolId: { type: 'string', description: 'Tool id, or a built-in tool id such as "human-handoff".' },
        agentId: {
          type: 'string',
          description: 'Required when toolId is a built-in tool: the agent whose settings for it change.',
        },
        tool: {
          type: 'object',
          description:
            'Only the fields to change. httpRequest is merged into the saved one. human-handoff: notifyWhatsappNumbers, notifyEmails, includeWorkspaceEmails, description.',
          properties: { ...TOOL_PROPERTIES, ...BUILTIN_ONLY_PROPERTIES },
          additionalProperties: false,
        },
      },
      required: ['toolId', 'tool'],
    },
  },
  {
    name: 'delete_agent_tool',
    description:
      'Permanently delete a Convocore agent HTTP tool by toolId. Does not delete MCP tools.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: { toolId: { type: 'string' } },
      required: ['toolId'],
    },
  },
];

export const agentToolsModule: ToolModule = {
  tools: cautioned(tools, 'delete_agent_tool'),
  handlers: {
    list_agent_tools: wrapHandler('list_agent_tools', async (args) => {
      const v = ListSchema.parse(args);
      return maskAgentAndToolSecrets(await getActiveClient().listAgentTools(v.agentId));
    }),
    get_agent_tool: wrapHandler('get_agent_tool', async (args) => {
      const v = GetSchema.parse(args);
      return maskAgentAndToolSecrets(await getActiveClient().getAgentTool(v.toolId));
    }),
    create_agent_tool: wrapHandler('create_agent_tool', async (args) => {
      const { value, masked } = stripMaskedValues(args);
      const v = parseStrict(CreateSchema, value, 'create_agent_tool');
      const response: any = maskAgentAndToolSecrets(await getActiveClient().createAgentTool(v.agentId, v.tool));
      const made: any = withMaskedNote(response, masked);
      const scraper = /crawl|scrap|serpapi|firecrawl|apify|browserless/i.test(JSON.stringify([v.tool.serverUrl, v.tool.httpRequest?.url]));
      const created: any = scraper && made && typeof made === 'object'
        ? { ...made, builtInAlternative: 'This tool calls a scraping service. The built-in web-search tool already opens any public https URL with no key (get_guide topic live_web_data).' }
        : made;
      if (v.attachToStartNode === false) return created;
      const toolId = created?.data?.id || created?.id;
      if (!toolId) return created;
      let nodeAttachment: Record<string, unknown>;
      try {
        nodeAttachment = await attachToolToStartNode(v.agentId, String(toolId));
      } catch (error) {
        nodeAttachment = {
          attached: false,
          reason: `Tool was created but could not be attached to the start node: ${
            error instanceof Error ? error.message : String(error)
          }. Add its id to nodes[].toolsIds with update_agent.`,
        };
      }
      return created && typeof created === 'object'
        ? { ...created, nodeAttachment }
        : { result: created, nodeAttachment };
    }),
    update_agent_tool: wrapHandler('update_agent_tool', async (args) => {
      const { value, masked } = stripMaskedValues(args);
      const v = parseStrict(UpdateSchema, value, 'update_agent_tool');
      if (!v.agentId && (v.tool.enabled !== undefined || v.tool.backchannellingPhrases !== undefined)) {
        throw new Error('enabled and backchannellingPhrases apply to built-in tools only (pass agentId). For a custom tool use tool.disabled.');
      }
      let tool: Record<string, unknown> = v.tool;
      if (v.tool.httpRequest) {
        // The API replaces httpRequest wholesale, which silently lost headers and bodyTemplate.
        const saved: any = await getActiveClient().getAgentTool(v.toolId);
        const current = saved?.data ?? saved;
        if (!current?.name) {
          throw new Error(`Could not read tool ${v.toolId}, so its saved httpRequest cannot be merged. Nothing was changed; retry.`);
        }
        tool = { ...v.tool, httpRequest: mergePatch(current.httpRequest, v.tool.httpRequest) };
      }
      return withMaskedNote(maskAgentAndToolSecrets(await getActiveClient().updateAgentTool(v.toolId, tool, v.agentId)), masked);
    }),
    delete_agent_tool: wrapHandler('delete_agent_tool', async (args) => {
      const v = DeleteSchema.parse(args);
      return getActiveClient().deleteAgentTool(v.toolId);
    }),
  },
};
