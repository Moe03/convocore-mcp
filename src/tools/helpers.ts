/**
 * Shared helpers for domain MCP tool modules.
 */

import { errorHint, withIssueSummary } from '../error-message.js';
import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { ConvocoreApiRequestError } from '../convocore-client.js';

export type ToolCallResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type ToolHandler = (args: unknown) => Promise<ToolCallResult>;

export type ToolModule = {
  tools: Tool[];
  handlers: Record<string, ToolHandler>;
};

export function jsonResult(payload: unknown): ToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function failedResult(payload: unknown): ToolCallResult {
  return { ...jsonResult(payload), isError: true };
}

export function normalizeDomainToolError(
  error: unknown,
  fallbackStage: string,
  extra: Record<string, unknown> = {}
): ToolCallResult {
  if (error instanceof ConvocoreApiRequestError) {
    return failedResult({
      success: false,
      message: withIssueSummary(error.message, error.issues),
      data: {
        stage: fallbackStage,
        errorType: 'api_request_error',
        endpoint: error.endpoint,
        method: error.method,
        status: error.status ?? null,
        code: error.code ?? null,
        issues: error.issues ?? [],
        response: error.responseData ?? null,
        constructiveFeedback: errorHint(error.status, error.message, Boolean(error.issues?.length)),
        ...extra,
      },
    });
  }

  if (error instanceof z.ZodError) {
    return failedResult({
      success: false,
      message: withIssueSummary('Invalid arguments', error.issues),
      data: {
        stage: fallbackStage,
        errorType: 'input_validation_error',
        issues: error.issues,
        ...extra,
      },
    });
  }

  if (error instanceof Error) {
    return failedResult({
      success: false,
      message: error.message,
      data: { stage: fallbackStage, errorType: 'error', ...extra },
    });
  }

  return failedResult({
    success: false,
    message: 'Unknown error',
    data: { stage: fallbackStage, errorType: 'unknown', ...extra },
  });
}

export function wrapHandler(
  toolName: string,
  fn: (args: unknown) => Promise<unknown>
): ToolHandler {
  return async (args) => {
    try {
      const result = await fn(args);
      return jsonResult(result);
    } catch (error) {
      return normalizeDomainToolError(error, toolName, { tool: toolName });
    }
  };
}

/** Common optional pagination fields for CRM list actions. */
export const PageFields = {
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(200).optional(),
};

/** Shared compact/full list mode (default compact). */
export { ListModeSchemaDescribe } from '../list-compact.js';
export const ListModeField = z
  .enum(['compact', 'full'])
  .optional()
  .default('compact')
  .describe(
    'compact (default): short summary fields only — token-cheap. full: complete API objects (heavy). Prefer get_* for one item.'
  );

/** Light-mode field shared by every tool that returns API data. */
export const LightModeField = z
  .enum(['compact', 'full'])
  .optional()
  .default('compact');

export { LightModeDescribe, applyLightMode } from '../light-mode.js';

export const LightModeProperty = {
  type: 'string',
  enum: ['compact', 'full'],
  description:
    'compact (default) = light mode: long text is cut and bulky blobs are replaced by a size marker. full = complete API response.',
} as const;

/** Fail with a clear message when an action is missing one of its inputs. */
export function requireFor<T extends Record<string, unknown>>(
  action: string,
  args: T,
  ...fields: Array<keyof T & string>
): void {
  const missing = fields.filter((field) => {
    const value = args[field];
    return value === undefined || value === null || value === '';
  });
  if (missing.length > 0) {
    throw new Error(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required for action=${action}`);
  }
}

export const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

/** Writes that add or edit data but never delete or overwrite it wholesale. */
export const CREATE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
