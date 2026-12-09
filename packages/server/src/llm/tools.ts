import { tool, jsonSchema, type ToolSet, type JSONSchema7 } from 'ai';
import type { MCPClientManager } from '../agent/mcp-client.js';
import { logger } from '../lib/logger.js';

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
