import { tool, jsonSchema, type ToolSet, type JSONSchema7 } from 'ai';
import type { MCPClientManager } from '../agent/mcp-client.js';
import { logger } from '../lib/logger.js';
import { callWithTimeout } from '../lib/tool-call.js';
import type { AnyAppTool, ToolContext } from '../tools/types.js';

type McpToolSource = Pick<MCPClientManager, 'getAllToolsForClaude' | 'callToolWithTimeout'>;

export interface McpToolOptions {
  /** MCP tool names to leave out (e.g. store_analysis for the analysis agent). */
  exclude?: string[];
  /** Per-call timeout passed to callToolWithTimeout. */
  timeoutMs: number;
  /** Current agent step, used only for log fields. */
  getIteration?: () => number;
}

/**
 * Wraps the tools of connected MCP servers as AI SDK tools.
 * Input is passed through unvalidated, and a failing tool returns `Error: ...` to the model
 * instead of throwing, so the agent can carry on, exactly as the hand-written loops did.
 */
export function mcpToolsToAiSdk(manager: McpToolSource, opts: McpToolOptions): ToolSet {
  const exclude = new Set(opts.exclude ?? []);
  const tools: ToolSet = {};

  for (const def of manager.getAllToolsForClaude()) {
    if (exclude.has(def.name)) continue;
    tools[def.name] = tool({
      description: def.description,
      inputSchema: jsonSchema<Record<string, unknown>>(def.input_schema as JSONSchema7),
      execute: async (input) => {
        const iteration = opts.getIteration?.();
        const t0 = Date.now();
        logger.info('tool_call', { tool: def.name, iteration });
        try {
          const result = await manager.callToolWithTimeout(def.name, input, opts.timeoutMs);
          logger.info('tool_done', { tool: def.name, duration_ms: Date.now() - t0, iteration });
          return result;
        } catch (e) {
          logger.error('tool_error', { tool: def.name, error: String(e), duration_ms: Date.now() - t0 });
          return `Error: ${String(e)}`;
        }
      },
    });
  }
  return tools;
}

export interface AppToolOptions {
  /** Whose data the history tools read and write. */
  userId: string;
  /** Tool names to leave out (e.g. store_analysis for the analysis agent). */
  exclude?: string[];
  /** Time limit per tool call, retry included. */
  timeoutMs: number;
  /** Current agent step, used only for log fields. */
  getIteration?: () => number;
}

/**
 * Exposes in-process AppTools to the AI SDK. Input is validated against the tool's Zod schema
 * (defaults applied; invalid input goes back to the model as an error). A tool that throws or
 * times out is rethrown, and the AI SDK hands the model an error result with the message, so the
 * run carries on, as it did over MCP.
 */
export function appToolsToAiSdk(appTools: AnyAppTool[], opts: AppToolOptions): ToolSet {
  const exclude = new Set(opts.exclude ?? []);
  const ctx: ToolContext = { userId: opts.userId };
  const tools: ToolSet = {};

  for (const appTool of appTools) {
    if (exclude.has(appTool.name)) continue;
    tools[appTool.name] = tool({
      description: appTool.description,
      inputSchema: appTool.inputSchema,
      execute: async (input) => {
        const iteration = opts.getIteration?.();
        const t0 = Date.now();
        logger.info('tool_call', { tool: appTool.name, iteration });
        try {
          const result = await callWithTimeout(appTool.name, () => appTool.execute(input, ctx), opts.timeoutMs);
          logger.info('tool_done', { tool: appTool.name, duration_ms: Date.now() - t0, iteration });
          return result;
        } catch (e) {
          logger.error('tool_error', { tool: appTool.name, error: String(e), duration_ms: Date.now() - t0 });
          throw e;
        }
      },
    });
  }
  return tools;
}
