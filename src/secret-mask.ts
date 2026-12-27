/**
 * Secrets of an exported / copied agent and its tools must not end up in the model's context: secret-named
 * fields, credentials in request headers, and the values of environment / secret variables are masked.
 * Masked values are recognised by stripMaskedValues, so writing one back never overwrites the real secret.
 */
import { BUILTIN_SYSTEM_TOOL_IDS } from './builtin-system-tools.js';
import { maskSecretFields } from './convocore-client.js';
import { maskEnvVariableValues } from './tools/agent-variables.js';

const CREDENTIAL_NAME = /authorization|cookie|token|secret|password|credential|api[_-]?key|^key$|^x-.*key$/i;
/** "Bearer {{var:ID}}" or "{param}" only points at a value, it is not one. */
const PLACEHOLDER = /\{\{?[^}]+\}\}?/;
const HIDDEN = '(hidden)';

const isBuiltinToolId = (id: string) => (BUILTIN_SYSTEM_TOOL_IDS as readonly string[]).includes(id);

function isLiteral(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !PLACEHOLDER.test(value);
}

function maskCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskCredentials);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if ((key === 'headers' || key === 'query') && child && typeof child === 'object' && !Array.isArray(child)) {
      out[key] = Object.fromEntries(
        Object.entries(child).map(([name, v]) => [name, isLiteral(v) && CREDENTIAL_NAME.test(name) ? HIDDEN : v])
      );
    } else {
      out[key] = maskCredentials(child);
    }
  }
  // Built-in tools are stored once for everyone: their owner ids belong to another workspace.
  if (typeof record.id === 'string' && isBuiltinToolId(record.id)) {
    delete out.userId;
    delete out.agentId;
  }
  // A tool input sent in a header, e.g. { key: "Authorization", in: "header", defaultValue: "Bearer ..." }.
  if (record.in === 'header' && record.isSecret !== false && CREDENTIAL_NAME.test(String(record.key ?? ''))) {
    for (const key of ['value', 'defaultValue']) if (isLiteral(record[key])) out[key] = HIDDEN;
  }
  return out;
}

/** For anything that holds tools or variables: a tool, a list of tools, a template, a cloned agent. */
export function maskAgentAndToolSecrets<T>(value: T): T {
  return maskSecretFields(maskCredentials(maskEnvVariableValues(value)) as T);
}

/** An export must also not name the owner of a built-in or foreign tool: those ids belong to another workspace. */
export function maskExportedTemplate(template: any): any {
  if (!template || typeof template !== 'object') return template;
  const owner = template.workspaceId ?? template.agentData?.ownerID;
  const tools = Array.isArray(template.tools)
    ? template.tools.map((tool: any) => {
        if (!tool?.userId || !owner || tool.userId === owner) return tool;
        const { userId: _user, agentId: _agent, sharing, ...rest } = tool;
        return sharing ? { ...rest, sharing: { ...sharing, ownerUserId: undefined } } : rest;
      })
    : template.tools;
  return maskAgentAndToolSecrets({ ...template, ...(tools ? { tools } : {}) });
}
