import { describe, it, expect, vi, beforeEach } from 'vitest';

import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { defineTool } from '../src/tools/types.js';

const { StockAnalysisOrchestrator } = await import('../src/agent/orchestrator.js');

const newsExecute = vi.fn();
const fakeTools = [
  defineTool({
    name: 'get_company_news',
    description: 'Get news',
    inputSchema: z.object({ symbol: z.string() }),
    outputSchema: z.array(z.unknown()),
    execute: newsExecute,
  }),
];

const validPayload = {
  schemaVersion: 1,
  symbol: 'AAPL',
  companyName: 'Apple Inc.',
  sentiment: 'Bullish',
  price: 182.5,
  peRatio: 28.1,
  marketCap: 2.8e12,
  beta: 1.29,
  week52High: 199.62,
  week52Low: 124.17,
  dividendYield: 0.0055,
  eps: 6.42,
  analystConsensus: 'Buy',
  analystPriceTarget: 210.0,
  bullCase: ['Strong ecosystem', 'Services growth'],
  bearCase: ['High valuation', 'China risk'],
  risks: ['Macro slowdown', 'Regulatory pressure'],
  catalysts: ['iPhone cycle', 'AI features'],
  valuation: 'Fair value',
  conclusion: 'Hold',
  completenessScore: 0.9,
  dataConfidence: 'high',
  missingFields: [],
};

beforeEach(() => {
  vi.clearAllMocks();
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const submitStep = (id: string, payload: unknown) => ({
  content: [{ type: 'tool-call' as const, toolCallId: id, toolName: 'submit_stock_analysis', input: JSON.stringify(payload) }],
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

describe('Orchestrator structured analysis', () => {
  it('captures valid submit_stock_analysis in structuredPayloads', async () => {
    const languageModel = new MockLanguageModelV4({
      doGenerate: [submitStep('tool_struct_1', validPayload), textStep('### AAPL - Apple Inc.\n\n**Sentiment:** Bullish')],
    });
    const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514', tools: fakeTools });

    const { report, structuredPayloads } = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

    expect(report).toContain('AAPL');
    expect(structuredPayloads.has('AAPL')).toBe(true);
    const data = structuredPayloads.get('AAPL') as typeof validPayload;
    expect(data.sentiment).toBe('Bullish');
    expect(data.beta).toBe(1.29);
  });

  it('returns {"status":"ok"} to the model and does not call any app tool for submit_stock_analysis', async () => {
    const languageModel = new MockLanguageModelV4({
      doGenerate: [submitStep('tool_struct_2', validPayload), textStep('Done.')],
    });
    const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

    await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

    expect(newsExecute).not.toHaveBeenCalled();
    const toolMessages = languageModel.doGenerateCalls[1].prompt.filter((m) => m.role === 'tool');
    const results = toolMessages.flatMap((m) => m.content as Array<{ toolCallId: string; output: { value: unknown } }>);
    expect(results[0].toolCallId).toBe('tool_struct_2');
    expect(results[0].output.value).toBe('{"status":"ok"}');
  });

  it('sets null entry for invalid submit_stock_analysis payload', async () => {
    const invalidPayload = { schemaVersion: 1, symbol: 'AAPL' }; // missing many required fields
    const languageModel = new MockLanguageModelV4({
      doGenerate: [submitStep('tool_struct_3', invalidPayload), textStep('Done.')],
    });
    const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'claude-sonnet-4-20250514', tools: fakeTools });

    const { structuredPayloads } = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

    expect(structuredPayloads.has('AAPL')).toBe(true);
    expect(structuredPayloads.get('AAPL')).toBeNull();
  });

  it('last submission for the same symbol wins', async () => {
    const languageModel = new MockLanguageModelV4({
      doGenerate: [
        submitStep('s1', { ...validPayload, sentiment: 'Bearish' }),
        submitStep('s2', validPayload),
        textStep('Done.'),
      ],
    });
    const orchestrator = new StockAnalysisOrchestrator({ languageModel, model: 'gemini-2.5-flash', tools: fakeTools });

    const { structuredPayloads } = await orchestrator.analyzeWatchlist([{ symbol: 'AAPL' }]);

    expect((structuredPayloads.get('AAPL') as typeof validPayload).sentiment).toBe('Bullish');
  });
});
