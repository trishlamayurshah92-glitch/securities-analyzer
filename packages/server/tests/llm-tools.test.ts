import { describe, it, expect, vi } from 'vitest';
import { mcpToolsToAiSdk } from '../src/llm/tools.js';
import { logger } from '../src/lib/logger.js';

const execOpts = { toolCallId: 't1', messages: [] } as any;

function fakeManager(callImpl: (name: string, args: Record<string, unknown>, timeoutMs: number) => Promise<string>) {
  return {
    getAllToolsForClaude: () => [
      {
        name: 'get_company_news',
        description: 'Get news',
        input_schema: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] },
      },
      { name: 'store_analysis', description: 'Store', input_schema: { type: 'object', properties: {} } },
    ],
    callToolWithTimeout: vi.fn(callImpl),
  };
}

describe('mcpToolsToAiSdk', () => {
  it('exposes each MCP tool except excluded ones', () => {
    const tools = mcpToolsToAiSdk(fakeManager(async () => '[]'), { exclude: ['store_analysis'], timeoutMs: 30_000 });
    expect(Object.keys(tools)).toEqual(['get_company_news']);
    expect(tools.get_company_news.description).toBe('Get news');
  });

  it('execute calls callToolWithTimeout with the input and timeoutMs', async () => {
    const manager = fakeManager(async () => '[{"headline":"x"}]');
    const tools = mcpToolsToAiSdk(manager, { timeoutMs: 30_000 });
    const result = await tools.get_company_news.execute!({ symbol: 'AAPL' }, execOpts);
    expect(manager.callToolWithTimeout).toHaveBeenCalledWith('get_company_news', { symbol: 'AAPL' }, 30_000);
    expect(result).toBe('[{"headline":"x"}]');
  });

  it('a failing tool returns "Error: ..." instead of throwing', async () => {
    const tools = mcpToolsToAiSdk(fakeManager(async () => { throw new Error('boom'); }), { timeoutMs: 30_000 });
    await expect(tools.get_company_news.execute!({ symbol: 'AAPL' }, execOpts)).resolves.toBe('Error: Error: boom');
  });

  it('does not validate input', async () => {
    const manager = fakeManager(async () => 'ok');
    const tools = mcpToolsToAiSdk(manager, { timeoutMs: 30_000 });
    await tools.get_company_news.execute!({}, execOpts);
    expect(manager.callToolWithTimeout).toHaveBeenCalledWith('get_company_news', {}, 30_000);
  });

  it('logs tool_call and tool_done with the tool name and current iteration', async () => {
    const info = vi.spyOn(logger, 'info');
    const tools = mcpToolsToAiSdk(fakeManager(async () => '[]'), { timeoutMs: 30_000, getIteration: () => 4 });
    await tools.get_company_news.execute!({ symbol: 'AAPL' }, execOpts);
    expect(info).toHaveBeenCalledWith('tool_call', { tool: 'get_company_news', iteration: 4 });
    expect(info).toHaveBeenCalledWith(
      'tool_done',
      expect.objectContaining({ tool: 'get_company_news', iteration: 4, duration_ms: expect.any(Number) }),
    );
    info.mockRestore();
  });

  it('logs tool_error with the error text', async () => {
    const error = vi.spyOn(logger, 'error');
    const tools = mcpToolsToAiSdk(fakeManager(async () => { throw new Error('boom'); }), { timeoutMs: 30_000 });
    await tools.get_company_news.execute!({ symbol: 'AAPL' }, execOpts);
    expect(error).toHaveBeenCalledWith(
      'tool_error',
      expect.objectContaining({ tool: 'get_company_news', error: 'Error: boom', duration_ms: expect.any(Number) }),
    );
    error.mockRestore();
  });
});
