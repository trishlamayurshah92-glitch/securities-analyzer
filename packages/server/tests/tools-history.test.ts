import { describe, it, expect, vi, beforeEach } from 'vitest';

const vs = vi.hoisted(() => ({ searchHistory: vi.fn(), storeAnalysis: vi.fn(), getSentimentTrend: vi.fn() }));
vi.mock('../src/lib/vector-store.js', () => vs);
// allTools also loads the fundamentals tools; keep yahoo-finance2 inert.
vi.mock('yahoo-finance2', () => ({ default: class {} }));

const { searchHistoryTool, storeAnalysisTool, getSentimentTrendTool } = await import('../src/tools/history.js');
const { allTools } = await import('../src/tools/index.js');

const ctx = { userId: 'user-42' };
const expectSchemaRoundTrip = (schema: { parse: (v: unknown) => unknown }, out: unknown) =>
  expect(schema.parse(out)).toEqual(out);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('search_history', () => {
  const match = {
    score: 0.91, symbol: 'AAPL', date: '2026-12-01T00:00:00.000Z', sentiment: 'Bullish', price: 200,
    text: 'Strong quarter', section: 'summary', company_name: 'Apple Inc.', pe_ratio: 30, market_cap: 3e12,
    beta: 1.2, week_52_high: 250, week_52_low: 150, dividend_yield: 0.005,
  };

  it("searches the caller's history with the given filters and passes results through", async () => {
    vs.searchHistory.mockResolvedValue([match]);
    const out = await searchHistoryTool.execute({ symbol: 'AAPL', query: 'risks', top_k: 3, section: 'risks' }, ctx);

    expect(vs.searchHistory).toHaveBeenCalledWith('user-42', 'AAPL', 'risks', 3, 'risks');
    expect(out).toEqual([match]);
    expectSchemaRoundTrip(searchHistoryTool.outputSchema, out);
  });

  it('defaults top_k to 5 and passes a missing section as null', async () => {
    vs.searchHistory.mockResolvedValue([]);
    const input = searchHistoryTool.inputSchema.parse({ symbol: 'AAPL', query: 'q' });
    await searchHistoryTool.execute(input, ctx);
    expect(vs.searchHistory).toHaveBeenCalledWith('user-42', 'AAPL', 'q', 5, null);
  });

  it('only accepts the known sections', () => {
    expect(searchHistoryTool.inputSchema.safeParse({ symbol: 'A', query: 'q', section: 'gossip' }).success).toBe(false);
  });
});

describe('store_analysis', () => {
  it("stores under the caller's userId with the same fields as before", async () => {
    vs.storeAnalysis.mockResolvedValue({ status: 'stored', id: '17' });
    const out = await storeAnalysisTool.execute(
      { symbol: 'AAPL', analysis_text: 'text', sentiment: 'Bullish', price: 200, company_name: 'Apple', beta: 1.2 },
      ctx,
    );

    expect(vs.storeAnalysis).toHaveBeenCalledWith('user-42', 'AAPL', 'text', 'Bullish', 200, {
      company_name: 'Apple', pe_ratio: undefined, market_cap: undefined, beta: 1.2,
      week_52_high: undefined, week_52_low: undefined, dividend_yield: undefined,
    });
    expect(JSON.stringify(out)).toBe('{"status":"stored","id":"17"}');
    expectSchemaRoundTrip(storeAnalysisTool.outputSchema, out);
  });
});

describe('get_sentiment_trend', () => {
  it("reads the caller's trend, with days defaulting to 30", async () => {
    const trend = [{ date: '2026-12-01', sentiment: 'Bullish', price: 200 }, { date: '2026-12-05', sentiment: 'Mixed', price: null }];
    vs.getSentimentTrend.mockResolvedValue(trend);
    const out = await getSentimentTrendTool.execute(getSentimentTrendTool.inputSchema.parse({ symbol: 'AAPL' }), ctx);

    expect(vs.getSentimentTrend).toHaveBeenCalledWith('user-42', 'AAPL', 30);
    expect(out).toEqual(trend);
    expectSchemaRoundTrip(getSentimentTrendTool.outputSchema, out);
  });
});

describe('allTools', () => {
  it('lists the 8 tools in the same order as the MCP servers', () => {
    expect(allTools.map((t) => t.name)).toEqual([
      'get_company_news', 'get_market_news',
      'get_stock_fundamentals', 'get_price_history', 'get_analyst_recommendations',
      'search_history', 'store_analysis', 'get_sentiment_trend',
    ]);
  });
});
