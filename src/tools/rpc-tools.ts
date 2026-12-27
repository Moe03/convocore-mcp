/**
 * Builder for action-based tools backed by the dashboard RPC gateway
 * (POST /rpc/{procedure}). Each action names the procedure it runs, the inputs it
 * needs, and optionally how to shape the input before sending it.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ConvocoreClient } from '../convocore-client.js';
import { getActiveClient } from '../request-context.js';
import {
  type ToolHandler,
  wrapHandler,
  LightModeProperty,
  applyLightMode,
  READ_ANNOTATIONS,
  WRITE_ANNOTATIONS,
} from './helpers.js';
import { maskAgentAndToolSecrets } from '../secret-mask.js';
import { cautionFor, CONFIRM_PROPERTY, requireConfirm } from './caution.js';

export type RpcAction = {
  procedure: string;
  /** One line shown to the model for this action. */
  summary: string;
  required?: string[];
  /** Bulk delete: the call must carry confirm=true. */
  confirm?: boolean;
  /** Shape the tool arguments into the procedure input. Defaults to passing them through. */
  input?: (
    args: Record<string, any>,
    client: ConvocoreClient
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
};

export type RpcToolSpec = {
  name: string;
  kind: 'read' | 'write';
  description: string;
  /** Deletes data or costs money: the standard caution line is appended to the description. */
  caution?: boolean;
  /** Returns whole agents or tools: secrets in the answer are masked. */
  maskSecrets?: boolean;
  /** Changes no data but spends credits, so it is not read-only. */
  spendsCredits?: boolean;
  actions: Record<string, RpcAction>;
  /** JSON-schema properties besides action and mode. */
  properties: Record<string, unknown>;
  required?: string[];
};

const ArgsSchema = z
  .object({ action: z.string(), mode: z.enum(['compact', 'full']).optional() })
  .passthrough();

export function buildRpcTool(spec: RpcToolSpec): { tool: Tool; handler: ToolHandler } {
  const actionNames = Object.keys(spec.actions);
  const actionLines = actionNames
    .map((name) => {
      const action = spec.actions[name];
      const needs = action.required?.length ? ` (needs ${action.required.join(', ')})` : '';
      return `${name}: ${action.summary}${needs}`;
    })
    .join(' | ');

  const needsConfirm = Object.values(spec.actions).some((action) => action.confirm);
  const properties: Record<string, unknown> = {
    ...spec.properties,
    ...(needsConfirm ? { confirm: CONFIRM_PROPERTY } : {}),
  };
  const validKeys = ['action', ...Object.keys(properties), 'mode'];

  const tool: Tool = {
    name: spec.name,
    description: `${spec.description} Actions: ${actionLines}${spec.caution ? `. ${cautionFor(spec.name)}` : ''}`,
    annotations: spec.kind === 'read' && !spec.spendsCredits ? READ_ANNOTATIONS : WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: actionNames },
        ...properties,
        mode: LightModeProperty,
      },
      required: ['action', ...(spec.required || [])],
    },
  };

  const handler = wrapHandler(spec.name, async (raw) => {
    const { action, mode, ...args } = ArgsSchema.parse(raw);
    const definition = Object.prototype.hasOwnProperty.call(spec.actions, action)
      ? spec.actions[action]
      : undefined;
    if (!definition) {
      throw new Error(`Unknown action "${action}". Use one of: ${actionNames.join(', ')}`);
    }
    // A misspelt argument (dry_run for dryRun) must never be silently dropped.
    const unknown = Object.keys(args).filter((key) => !validKeys.includes(key));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown argument${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} for ${spec.name}. Valid keys: ${validKeys.join(', ')}.`
      );
    }
    // The API rejects (or silently cuts) page sizes above its maximum.
    for (const [key, schema] of Object.entries(properties)) {
      const max = (schema as { maximum?: number }).maximum;
      const value = (args as Record<string, unknown>)[key];
      if (max !== undefined && typeof value === 'number' && value > max) {
        (args as Record<string, unknown>)[key] = max;
      }
    }
    const missing = [...(spec.required || []), ...(definition.required || [])].filter((field) => {
      const value = (args as Record<string, unknown>)[field];
      return value === undefined || value === null || value === '';
    });
    if (missing.length > 0) {
      throw new Error(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required for action=${action}`);
    }
    if (definition.confirm) requireConfirm(action, (args as Record<string, unknown>).confirm);
    const client = getActiveClient();
    const input = definition.input ? await definition.input(args, client) : Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'confirm'));
    const result = await client.rpc(definition.procedure, input);
    return applyLightMode(mode, spec.maskSecrets ? maskAgentAndToolSecrets(result) : result);
  });

  return { tool, handler };
}

export function buildRpcModule(specs: RpcToolSpec[]): {
  tools: Tool[];
  handlers: Record<string, ToolHandler>;
} {
  const tools: Tool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  for (const spec of specs) {
    const built = buildRpcTool(spec);
    tools.push(built.tool);
    handlers[spec.name] = built.handler;
  }
  return { tools, handlers };
}

/** Keep only the listed keys that were actually provided. */
export function pick(args: Record<string, any>, ...keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}
