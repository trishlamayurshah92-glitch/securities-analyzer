import { describe, it, expect, vi, beforeEach } from 'vitest';
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';

// The analysis agent must not start MCP servers any more; this mock lets a test prove it.
const MockMCPClientManager = vi.hoisted(() => vi.fn());
vi.mock('../src/agent/mcp-client.js', () => ({ MCPClientManager: MockMCPClientManager }));
// The default tool list loads these; keep them inert.
vi.mock('../src/lib/vector-store.js', () => ({ searchHistory: vi.fn(), storeAnalysis: vi.fn(), getSentimentTrend: vi.fn() }));
vi.mock('yahoo-finance2', () => ({ default: class {} }));

const { StockAnalysisOrchestrator } = await import('../src/agent/orchestrator.js');
const { defineTool } = await import('../src/tools/types.js');

const newsExecute = vi.fn();
const fakeTools = [
  defineTool({
    name: 'get_company_news',
    description: 'Get news',
    inputSchema: z.object({ symbol: z.string() }),
    outputSchema: z.array(z.object({ headline: z.string() })),
    execute: newsExecute,
  }),
  defineTool({
    name: 'store_analysis',
    description: 'Store an analysis',
    inputSchema: z.object({}),
    outputSchema: z.object({ status: z.string() }),
    execute: async () => ({ status: 'stored' }),
  }),
];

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
      newsExecute.mockResolvedValue([{ headline: 'Apple hits record' }]);
      const languageModel = new MockLanguageModelV4({
        doGenerate: [toolStep('get_company_news', { symbol: 'AAPL' }), textStep('# AAPL Analysis\n\nLooks great!')],
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

      const result = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(result.report).toBe('# AAPL Analysis\n\nLooks great!');
      expect(newsExecute).toHaveBeenCalledWith({ symbol: 'AAPL' }, { userId: '' });
      expect(toolResultsSentTo(languageModel, 1)).toContain('Apple hits record');
    });

    it('handles tool errors gracefully', async () => {
      newsExecute.mockRejectedValue(new Error('upstream failed'));
      const languageModel = new MockLanguageModelV4({
        doGenerate: [toolStep('get_company_news', { symbol: 'AAPL' }), textStep('Error handled.')],
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

      const result = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(result.report).toBe('Error handled.');
      expect(toolResultsSentTo(languageModel, 1)).toContain('upstream failed');
    });

    it('returns empty string when final text is empty', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

      const result = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(result.report).toBe('');
    });

    it('does not expose store_analysis to the model', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

      await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

      const toolNames = (languageModel.doGenerateCalls[0].tools ?? []).map((t) => t.name);
      expect(toolNames).toContain('get_company_news');
      expect(toolNames).toContain('submit_stock_analysis');
      expect(toolNames).not.toContain('store_analysis');
    });

    it('sends maxOutputTokens 8192 only for claude models', async () => {
      const claude = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      await new StockAnalysisOrchestrator({ languageModel: claude, model: 'claude-sonnet-4-20250514', tools: fakeTools })
        .analyzeWatchlist([{ symbol: 'AAPL' }]);
      expect(claude.doGenerateCalls[0].maxOutputTokens).toBe(8192);

      const gemini = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      await new StockAnalysisOrchestrator({ languageModel: gemini, model: 'gemini-2.5-flash', tools: fakeTools })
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
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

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
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514', tools: fakeTools });

      await expect(orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }])).rejects.toThrow(TypeError);
    });
  });

  describe('in-process tools', () => {
    it('does not start MCP servers', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

      await orchestrator.setup();
      await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);
      await orchestrator.cleanup();

      expect(MockMCPClientManager).not.toHaveBeenCalled();
    });

    it("passes the user's id to the tools", async () => {
      newsExecute.mockResolvedValue([]);
      const languageModel = new MockLanguageModelV4({
        doGenerate: [toolStep('get_company_news', { symbol: 'AAPL' }), textStep('done')],
      });
      await new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools, userId: 'user-42' })
        .analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect(newsExecute).toHaveBeenCalledWith({ symbol: 'AAPL' }, { userId: 'user-42' });
    });

    it('uses every in-process tool by default, except store_analysis', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
      await new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash' }).analyzeWatchlist([{ symbol: 'AAPL' }]);

      expect((languageModel.doGenerateCalls[0].tools ?? []).map((t) => t.name)).toEqual([
        'get_company_news', 'get_market_news',
        'get_stock_fundamentals', 'get_price_history', 'get_analyst_recommendations',
        'search_history', 'get_sentiment_trend',
        'submit_stock_analysis',
      ]);
    });
  });

  describe('ToolLoopError', () => {
    it('throws ToolLoopError after 30 iterations', async () => {
      newsExecute.mockResolvedValue([]);
      const languageModel = new MockLanguageModelV4({
        doGenerate: async () => toolStep('get_company_news', { symbol: 'AAPL' }),
      });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514', tools: fakeTools });

      await expect(orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }])).rejects.toThrow(
        'Exceeded maximum tool iterations',
      );
      expect(languageModel.doGenerateCalls).toHaveLength(30);
    }, 10000);
  });

  describe('multiple symbols', () => {
    it('includes all symbols in user message', async () => {
      const languageModel = new MockLanguageModelV4({ doGenerate: [textStep('Report for all stocks.')] });
      const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514', tools: fakeTools });

      await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }, { symbol: 'NVDA' }, { symbol: 'TSLA' }]);

      const userMessage = JSON.stringify(languageModel.doGenerateCalls[0].prompt.find((m) => m.role === 'user'));
      expect(userMessage).toContain('AAPL');
      expect(userMessage).toContain('NVDA');
      expect(userMessage).toContain('TSLA');
    });
  });
});
