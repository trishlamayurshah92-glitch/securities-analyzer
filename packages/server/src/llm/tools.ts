import { tool, type ToolSet } from 'ai';
import { logger } from '../lib/logger.js';
import { callWithTimeout } from '../lib/tool-call.js';
import type { AnyAppTool, ToolContext } from '../tools/types.js';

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
