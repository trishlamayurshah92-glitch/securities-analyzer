import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { MockLanguageModelV4 } from 'ai/test';
import { appToolsToAiSdk } from '../src/llm/tools.js';
import { runAgent } from '../src/llm/engine.js';
import { defineTool, type ToolContext } from '../src/tools/types.js';
import { logger } from '../src/lib/logger.js';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const toolStep = (name: string, input: unknown) => ({
  content: [{ type: 'tool-call' as const, toolCallId: 'c1', toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
  usage,
  warnings: [],
});
const textStep = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage,
  warnings: [],
});

const execute = vi.fn(async (input: { symbol: string; days: number }, _ctx: ToolContext) => {
  if (input.symbol === 'FAIL') throw new Error('db down');
  return { symbol: input.symbol, days: input.days, price: null };
});
const trendTool = defineTool({
  name: 'get_trend',
  description: 'Get the trend.',
  inputSchema: z.object({ symbol: z.string(), days: z.number().default(30) }),
  outputSchema: z.object({ symbol: z.string(), days: z.number(), price: z.null() }),
  execute,
});
const storeTool = defineTool({
  name: 'store_analysis',
  description: 'Store.',
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  execute: async () => ({}),
});

/** Runs one tool call through the real engine and returns the tool message the model got back. */
async function runOneToolCall(input: unknown, opts: { userId?: string } = {}) {
  const model = new MockLanguageModelV4({ doGenerate: [toolStep('get_trend', input), textStep('done')] });
  const tools = appToolsToAiSdk([trendTool, storeTool], { userId: opts.userId ?? 'u1', timeoutMs: 1000 });
  const result = await runAgent({
    model, modelName: 'mock', system: 'S', messages: [{ role: 'user', content: 'go' }],
    tools, maxSteps: 5, timeoutMs: 5000,
  });
  const toolMessage = model.doGenerateCalls[1].prompt.find((m) => m.role === 'tool');
  return { result, toolMessage: JSON.stringify(toolMessage) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('appToolsToAiSdk', () => {
  it('exposes every tool except excluded ones, with descriptions', () => {
    const tools = appToolsToAiSdk([trendTool, storeTool], { userId: 'u1', timeoutMs: 1000, exclude: ['store_analysis'] });
    expect(Object.keys(tools)).toEqual(['get_trend']);
    expect(tools.get_trend.description).toBe('Get the trend.');
  });

  it("calls execute with defaults applied and the caller's userId", async () => {
    await runOneToolCall({ symbol: 'AAPL' }, { userId: 'user-42' });
    expect(execute).toHaveBeenCalledWith({ symbol: 'AAPL', days: 30 }, { userId: 'user-42' });
  });

  it('sends the result object to the model as JSON', async () => {
    const { toolMessage } = await runOneToolCall({ symbol: 'AAPL', days: 7 });
    expect(toolMessage).toContain('"type":"json"');
    expect(toolMessage).toContain('{"symbol":"AAPL","days":7,"price":null}');
  });

  it('a throwing tool reaches the model as an error with the message, and the run completes', async () => {
    const { result, toolMessage } = await runOneToolCall({ symbol: 'FAIL' });
    expect(toolMessage).toContain('error');
    expect(toolMessage).toContain('db down');
    expect(result.text).toBe('done');
  });

  it('invalid input reaches the model as an error, and the run completes', async () => {
    const { result, toolMessage } = await runOneToolCall({ symbol: 5 });
    expect(execute).not.toHaveBeenCalled();
    expect(toolMessage).toContain('error');
    expect(toolMessage).toContain('get_trend');
    expect(result.text).toBe('done');
  });

  it('applies the time limit', async () => {
    const slow = defineTool({ ...trendTool, name: 'slow', execute: () => new Promise(() => {}) });
    const tools = appToolsToAiSdk([slow], { userId: 'u1', timeoutMs: 30 });
    await expect(
      tools.slow.execute!({ symbol: 'AAPL', days: 1 }, { toolCallId: 't', messages: [] } as never),
    ).rejects.toThrow('Tool "slow" timed out after 30ms');
  });

  it('logs tool_call, tool_done and tool_error', async () => {
    const info = vi.spyOn(logger, 'info');
    const error = vi.spyOn(logger, 'error');
    const tools = appToolsToAiSdk([trendTool], { userId: 'u1', timeoutMs: 1000, getIteration: () => 2 });
    const opts = { toolCallId: 't', messages: [] } as never;

    await tools.get_trend.execute!({ symbol: 'AAPL', days: 1 }, opts);
    expect(info).toHaveBeenCalledWith('tool_call', { tool: 'get_trend', iteration: 2 });
    expect(info).toHaveBeenCalledWith('tool_done', expect.objectContaining({ tool: 'get_trend', iteration: 2, duration_ms: expect.any(Number) }));

    await expect(tools.get_trend.execute!({ symbol: 'FAIL', days: 1 }, opts)).rejects.toThrow('db down');
    expect(error).toHaveBeenCalledWith('tool_error', expect.objectContaining({ tool: 'get_trend', error: 'Error: db down' }));
    info.mockRestore();
    error.mockRestore();
  });
});
