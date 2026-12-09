import { describe, it, expect, vi, beforeEach } from 'vitest';
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

// Mock the MCP client manager
const mockGetAllTools = vi.fn();
const mockCallTool = vi.fn();
const mockCleanup = vi.fn();
const mockConnectServer = vi.fn();

vi.mock('../src/agent/mcp-client.js', () => ({
  MCPClientManager: vi.fn().mockImplementation(() => ({
    connectServer: mockConnectServer,
    getAllToolsForClaude: mockGetAllTools,
    callTool: mockCallTool,
    callToolWithTimeout: (name: string, args: Record<string, unknown>) => mockCallTool(name, args),
    cleanup: mockCleanup,
  })),
}));

const { StockAnalysisOrchestrator } = await import('../src/agent/orchestrator.js');

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
let callId = 0;
const toolStep = (name: string, input: unknown) => ({
  content: [{ type: 'tool-call' as const, toolCallId: `c${callId++}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
  usage,
  warnings: [],
});
const textStep = (text: string) => ({
  content: text ? [{ type: 'text' as const, text }] : [],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage,
  warnings: [],
});
const toolResultsSentTo = (model: MockLanguageModelV4, call: number) =>
  JSON.stringify(model.doGenerateCalls[call].prompt.filter((m) => m.role === 'tool'));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAllTools.mockReturnValue([
    {
      name: 'get_company_news',
      description: 'Get news',
      input_schema: { type: 'object', properties: { symbol: { type: 'string' } } },
    },
    {
      name: 'store_analysis',
      description: 'Store an analysis',
      input_schema: { type: 'object', properties: {} },
    },
  ]);
});

describe('StockAnalysisOrchestrator', () => {
  describe('model detection', () => {
    it('defaults to gemini-2.5-flash', () => {
      const orchestrator = new StockAnalysisOrchestrator();
      expect(orchestrator.model).toBe('gemini-2.5-flash');
    });

    it('accepts custom model', () => {
      const orchestrator = new StockAnalysisOrchestrator({ model: 'claude-sonnet-4-20250514' });
      expect(orchestrator.model).toBe('claude-sonnet-4-20250514');
    });
  });

  describe('tool loop', () => {
    it('processes tool calls and returns final text', async () => {
      mockCallTool.mockResolvedValue('[{"headline": "Apple hits record"}]');
      const languageModel = new MockLanguageModelV4({
        doGenerate: [toolStep('get_company_news', { symbol: 'AAPL' }), textStep('# AAPL Analysis\n\nLooks great!')],
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash' });

      const result = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(result.report).toBe('# AAPL Analysis\n\nLooks great!');
      expect(mockCallTool).toHaveBeenCalledWith('get_company_news', { symbol: 'AAPL' });
      expect(toolResultsSentTo(languageModel, 1)).toContain('Apple hits record');
    });

    it('handles tool errors gracefully', async () => {
      mockCallTool.mockRejectedValue(new Error('MCP connection failed'));
      const languageModel = new MockLanguageModelV4({
        doGenerate: [toolStep('get_company_news', { symbol: 'AAPL' }), textStep('Error handled.')],
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash' });

      const result = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(result.report).toBe('Error handled.');
      expect(toolResultsSentTo(languageModel, 1)).toContain('Error: Error: MCP connection failed');
    });

    it('returns empty string when final text is empty', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash' });

      const result = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(result.report).toBe('');
    });

    it('does not expose store_analysis to the model', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash' });

      await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      const toolNames = (languageModel.doGenerateCalls[0].tools ?? []).map((t) => t.name);
      expect(toolNames).toContain('get_company_news');
      expect(toolNames).toContain('submit_stock_analysis');
      expect(toolNames).not.toContain('store_analysis');
    });

    it('sends maxOutputTokens 8192 only for claude models', async () => {
      const claude = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      await new StockAnalysisOrchestrator({ languageModel: claude, model: 'claude-sonnet-4-20250514' })
        .analyzeWatchlist([{ symbol: 'AAPL' }]);
      expect(claude.doGenerateCalls[0].maxOutputTokens).toBe(8192);

      const gemini = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      await new StockAnalysisOrchestrator({ languageModel: gemini, model: 'gemini-2.5-flash' })
        .analyzeWatchlist([{ symbol: 'AAPL' }]);
      expect(gemini.doGenerateCalls[0].maxOutputTokens).toBeUndefined();
    });
  });

  describe('LLM provider failures', () => {
    it('turns a 402 from the provider into LLM_QUOTA_EXCEEDED', async () => {
      const languageModel = new MockLanguageModelV4({
        doGenerate: async () => {
          throw new APICallError({
            message: 'Payment Required',
            url: 'https://generativelanguage.googleapis.com',
            requestBodyValues: {},
            statusCode: 402,
          });
        },
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash' });

      await expect(orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }])).rejects.toMatchObject({
        code: 'LLM_QUOTA_EXCEEDED',
        statusCode: 503,
      });
    });

    it('rethrows non-provider errors unchanged', async () => {
      const languageModel = new MockLanguageModelV4({
        doGenerate: async () => {
          throw new TypeError('Cannot read properties of undefined');
        },
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514' });

      await expect(orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }])).rejects.toThrow(TypeError);
    });
  });

  describe('cleanup', () => {
    it('delegates to MCPClientManager', async () => {
      const orchestrator = new StockAnalysisOrchestrator({ model: 'gpt-4o-mini' });
      await orchestrator.cleanup();
      expect(mockCleanup).toHaveBeenCalled();
    });
  });

  describe('ToolLoopError', () => {
    it('throws ToolLoopError after 30 iterations', async () => {
      mockCallTool.mockResolvedValue('[]');
      const languageModel = new MockLanguageModelV4({
        doGenerate: async () => toolStep('get_company_news', { symbol: 'AAPL' }),
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514' });

      await expect(orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }])).rejects.toThrow(
        'Exceeded maximum tool iterations',
      );
      expect(languageModel.doGenerateCalls).toHaveLength(30);
    }, 10000);
  });

  describe('multiple symbols', () => {
    it('includes all symbols in user message', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('Report for all stocks.')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514' });

      await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }, { symbol: 'NVDA' }, { symbol: 'TSLA' }]);

      const userMessage = JSON.stringify(languageModel.doGenerateCalls[0].prompt.find((m) => m.role === 'user'));
      expect(userMessage).toContain('AAPL');
      expect(userMessage).toContain('NVDA');
      expect(userMessage).toContain('TSLA');
    });
  });
});
