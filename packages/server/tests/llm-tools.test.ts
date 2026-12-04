import { describe, it, expect, vi } from 'vitest';
import { mcpToolsToAiSdk } from '../src/llm/tools.js';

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
});
