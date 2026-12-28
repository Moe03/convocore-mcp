import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import { type ToolModule, wrapHandler } from './helpers.js';
import { interactFailure } from '../interact-result.js';
import { cautioned } from './caution.js';

const TestAgentToolSchema = z.object({
  agentId: z.string(),
  toolId: z.string(),
  toolName: z.string(),
  mode: z.enum(['validate', 'generate-and-test']).default('generate-and-test'),
  message: z
    .string()
    .optional()
    .describe('Optional user message to drive the test turn. Defaults to a short probe.'),
  convoId: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
});

const TestAgentToolRequestSchema = z.object({
  toolId: z.string(),
  fieldOverrides: z
    .record(z.unknown())
    .optional()
    .describe('AI-input values by variable key (e.g. {"whatsapp":"5939..."}). Keys that are not inputs of this tool are ignored for custom HTTP tools.'),
  bodyOverride: z
    .unknown()
    .optional()
    .describe('Replace the entire JSON body (ignores field body assembly when set).'),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
});

const RunAutoTestSchema = z.object({
  agentId: z.string(),
  config: z
    .object({
      testMode: z
        .enum([
          'full',
          'kb-only',
          'tools-only',
          'prompt-only',
          'with-tools',
          'with-kb',
        ])
        .optional(),
      maxTurns: z.number().optional(),
      naturalEnd: z.boolean().optional(),
      testScenario: z.string().optional(),
      enabledToolIds: z.array(z.string()).optional(),
      enableKB: z.boolean().optional(),
    })
    .optional(),
});

const tools: Tool[] = [
  {
    name: 'test_agent_tool',
    description:
      'Check one HTTP/API action configured on a Convocore agent. Both modes call the action\'s URL for real, so the remote API may record or act on the request; generate-and-test also has the agent fill in sample inputs. Spends credits like a chat turn.',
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
        toolId: { type: 'string' },
        toolName: { type: 'string' },
        mode: {
          type: 'string',
          enum: ['validate', 'generate-and-test'],
          description: 'Default generate-and-test.',
        },
        message: { type: 'string' },
        convoId: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['agentId', 'toolId', 'toolName'],
    },
  },
  {
    name: 'test_agent_tool_request',
    description:
      "Send a real HTTP request for a saved agent tool, without the AI model. A custom HTTP request is replayed as the live agent sends it (body template, headers, query, environment variables), with fieldOverrides as the input values by variable key; other tools are built from fields[]. Environment values and auth headers are masked in the preview. The remote API may record or act on the request.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        toolId: { type: 'string' },
        fieldOverrides: { type: 'object' },
        bodyOverride: {},
        timeoutMs: { type: 'number' },
      },
      required: ['toolId'],
    },
  },
  {
    name: 'run_agent_auto_test',
    description:
      'Start Convocore automated agent test suite (POST /auto-test/run). Modes include tools-only, with-tools, kb-only, full. Returns testId/status/score. Prefer this for broader regression; use test_agent_tool for a single tool.',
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
        config: {
          type: 'object',
          properties: {
            testMode: {
              type: 'string',
              enum: [
                'full',
                'kb-only',
                'tools-only',
                'prompt-only',
                'with-tools',
                'with-kb',
              ],
            },
            maxTurns: { type: 'number' },
            naturalEnd: { type: 'boolean' },
            testScenario: { type: 'string' },
            enabledToolIds: { type: 'array', items: { type: 'string' } },
            enableKB: { type: 'boolean' },
          },
        },
      },
      required: ['agentId'],
    },
  },
];

/** A failed target came back as success:false with no reason, so the model could not tell a bad URL from a bad key. */
export function withRequestFailure(result: any): any {
  if (!result || typeof result !== 'object' || result.success !== false || result.message) return result;
  const response = result.response ?? {};
  const status = Number(response.statusCode ?? response.status) || 0;
  const reason = status
    ? `The tool's server answered HTTP ${status}. Its reply is in response.`
    : "The tool's server gave no answer: check the URL and that the server is reachable.";
  return { success: false, message: reason, data: { errorType: status ? 'target_http_error' : 'target_unreachable' }, ...result };
}

export const testingModule: ToolModule = {
  tools: cautioned(tools, 'test_agent_tool_request'),
  handlers: {
    test_agent_tool: wrapHandler('test_agent_tool', async (args) => {
      const v = TestAgentToolSchema.parse(args);
      const client = getActiveClient();
      const convoId =
        v.convoId?.trim() ||
        `mcp-tool-test-${v.toolId}-${Date.now()}`;
      const result = await client.interactWithAgent(
        {
          agentId: v.agentId,
          convoId,
          bucket: client.getDefaultInteractBucket(),
          prompt:
            v.message ||
            `Please exercise the tool "${v.toolName}" as a test.`,
          isTest: true,
          toolTest: {
            toolId: v.toolId,
            toolName: v.toolName,
            mode: v.mode,
          },
        },
        { timeoutMs: v.timeoutMs ?? 120_000 }
      );
      const failure = interactFailure(result, v.message);
      if (failure) throw new Error(failure);
      return {
        success: true,
        mode: v.mode,
        toolId: v.toolId,
        toolName: v.toolName,
        convoId,
        interact: {
          assistantText: result.assistantText,
          uiEngineEnabled: result.uiEngineEnabled,
          uiEngineSummary: result.uiEngineSummary,
          actions: result.actions,
          metadata: result.metadata,
          closeCode: result.closeCode,
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          chunkCount: result.chunks.length,
        },
      };
    }),
    test_agent_tool_request: wrapHandler(
      'test_agent_tool_request',
      async (args) => {
        const v = TestAgentToolRequestSchema.parse(args);
        return withRequestFailure(
          await getActiveClient().testAgentToolRequest({
            toolId: v.toolId,
            fieldOverrides: v.fieldOverrides,
            bodyOverride: v.bodyOverride,
            timeoutMs: v.timeoutMs,
          })
        );
      }
    ),
    run_agent_auto_test: wrapHandler('run_agent_auto_test', async (args) => {
      const v = RunAutoTestSchema.parse(args);
      return getActiveClient().runAgentAutoTest({
        agentId: v.agentId,
        config: v.config,
      });
    }),
  },
};
