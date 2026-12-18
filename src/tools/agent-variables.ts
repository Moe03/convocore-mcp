import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import { parseStrict, stripMaskedValues, withMaskedNote } from '../strict-args.js';
import { type ToolModule, wrapHandler } from './helpers.js';
import { cautioned } from './caution.js';

const VariableBody = z.object({
  key: z.string().optional(),
  description: z.string().optional(),
  type: z.enum(['string', 'number', 'boolean', 'system']).optional(),
  in: z.enum(['input', 'query', 'body', 'header', 'path']).optional(),
  value: z.unknown().optional(),
  defaultValue: z.unknown().optional(),
  required: z.boolean().optional(),
  reusable: z.boolean().optional(),
  isEnv: z.boolean().optional(),
  isSecret: z.boolean().nullable().optional(),
  isSystem: z.boolean().optional(),
  isGlobal: z.boolean().optional(),
});

const VARIABLE_PROPERTIES = {
  key: { type: 'string', description: 'Argument / variable name. Required on create.' },
  description: { type: 'string', description: 'What it holds; the model reads this to fill AI inputs.' },
  type: { type: 'string', enum: ['string', 'number', 'boolean', 'system'], description: 'Value type.' },
  in: { type: 'string', enum: ['input', 'query', 'body', 'header', 'path'], description: 'Where a tool request sends it.' },
  value: { description: 'Current value.' },
  defaultValue: { description: 'Used when nothing fills it. For env variables this holds the secret / config value.' },
  required: { type: 'boolean', description: 'The model must provide it.' },
  reusable: { type: 'boolean', description: 'Can be used by several tools.' },
  isEnv: { type: 'boolean', description: 'Fixed config / secret, referenced as {{var:ID}}; never shown to the model.' },
  isSecret: { type: ['boolean', 'null'], description: 'Secret value: sent to tools, never shown to the model. null = automatic.' },
  isSystem: { type: 'boolean', description: 'System variable reserved for the platform.' },
  isGlobal: { type: 'boolean', description: 'Available everywhere in the agent.' },
};

const variableSchema = (description: string) => ({
  type: 'object' as const,
  description,
  properties: VARIABLE_PROPERTIES,
  additionalProperties: false,
});

const ENV_VALUE_MASK = '•••••••• (hidden: secret or environment variable)';

/**
 * Environment and secret variables hold API keys. Never hand their values back to the
 * model: mask value/defaultValue on every variable flagged isEnv or isSecret, at any depth.
 */
export function maskEnvVariableValues<T>(payload: T): T {
  if (Array.isArray(payload)) {
    return payload.map((entry) => maskEnvVariableValues(entry)) as unknown as T;
  }
  if (!payload || typeof payload !== 'object') return payload;
  const record = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = maskEnvVariableValues(value);
  }
  if (record.isEnv === true || record.isSecret === true) {
    for (const key of ['value', 'defaultValue'] as const) {
      const current = record[key];
      if (current !== undefined && current !== null && current !== '') {
        out[key] = ENV_VALUE_MASK;
      }
    }
  }
  return out as T;
}

const ListSchema = z.object({ agentId: z.string() });
const GetSchema = z.object({ variableId: z.string() });
const CreateSchema = z.object({
  agentId: z.string(),
  variable: VariableBody,
});
const UpdateSchema = z.object({
  variableId: z.string(),
  variable: VariableBody,
});
const DeleteSchema = z.object({ variableId: z.string() });

const tools: Tool[] = [
  {
    name: 'list_agent_variables',
    description:
      'List variables on a Convocore agent (env/global/system keys used in prompts and tools). Not MCP variables. Values of environment (isEnv) and secret (isSecret) variables are masked. To trial overrides in a chat turn use interact_with_agent with variablesOverrides / initNodesOptions.',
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
    name: 'get_agent_variable',
    description: 'Get one Convocore agent variable by variableId. The value of an environment (isEnv) or secret (isSecret) variable is masked.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: { variableId: { type: 'string' } },
      required: ['variableId'],
    },
  },
  {
    name: 'create_agent_variable',
    description:
      'Add a variable to a Convocore agent. Typical fields: key, type, defaultValue, description, in (body|query|header|path), required, isEnv, isSecret, isGlobal. ' +
      'AI inputs: the model fills them; list their ids in a tool variablesIds. An optional input that is not filled sends its defaultValue. ' +
      'Environment variables (isEnv: true) hold fixed config/secrets: the value is stored in defaultValue and is referenced in a tool request as {{var:VARIABLE_ID}} — do not add them to variablesIds. ' +
      'Set isSecret: true on any API key, token or password: a secret value is sent to tools but never shown to the agent\'s AI model (prompts, captured info, tool results). A variable sent in a tool request header is secret automatically; isSecret: false opts out. ' +
      'To keep a secret out of this chat, create it with a placeholder defaultValue and have the owner enter the real value in the dashboard: open the tool editor, type { in a request field (or use Variables), open the variable, keep ENV on and fill "Value". Responses mask env values.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        variable: variableSchema('The new variable. key is required.'),
      },
      required: ['agentId', 'variable'],
    },
  },
  {
    name: 'update_agent_variable',
    description: 'Patch an existing Convocore agent variable by variableId. Pass only fields to change. Never send back a masked env/secret value as defaultValue — omit it to keep the stored value. Set isSecret: true to hide an API key from the agent\'s AI model.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        variableId: { type: 'string' },
        variable: variableSchema('Only the fields to change.'),
      },
      required: ['variableId', 'variable'],
    },
  },
  {
    name: 'delete_agent_variable',
    description: 'Permanently delete a Convocore agent variable by variableId.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: { variableId: { type: 'string' } },
      required: ['variableId'],
    },
  },
];

export const agentVariablesModule: ToolModule = {
  tools: cautioned(tools, 'delete_agent_variable'),
  handlers: {
    list_agent_variables: wrapHandler('list_agent_variables', async (args) => {
      const v = ListSchema.parse(args);
      return maskEnvVariableValues(await getActiveClient().listAgentVariables(v.agentId));
    }),
    get_agent_variable: wrapHandler('get_agent_variable', async (args) => {
      const v = GetSchema.parse(args);
      return maskEnvVariableValues(await getActiveClient().getAgentVariable(v.variableId));
    }),
    create_agent_variable: wrapHandler('create_agent_variable', async (args) => {
      const { value, masked } = stripMaskedValues(args);
      const v = parseStrict(CreateSchema, value, 'create_agent_variable');
      const result = await getActiveClient().createAgentVariable(v.agentId, v.variable);
      return withMaskedNote(maskEnvVariableValues(result), masked);
    }),
    update_agent_variable: wrapHandler('update_agent_variable', async (args) => {
      // Masked values (ours or the API's) are dropped so they never overwrite the real one.
      const { value, masked } = stripMaskedValues(args);
      const v = parseStrict(UpdateSchema, value, 'update_agent_variable');
      const result = await getActiveClient().updateAgentVariable(v.variableId, v.variable);
      return withMaskedNote(maskEnvVariableValues(result), masked);
    }),
    delete_agent_variable: wrapHandler('delete_agent_variable', async (args) => {
      const v = DeleteSchema.parse(args);
      return getActiveClient().deleteAgentVariable(v.variableId);
    }),
  },
};
