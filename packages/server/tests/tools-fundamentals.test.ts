import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const yf = vi.hoisted(() => ({ quoteSummary: vi.fn(), chart: vi.fn() }));
vi.mock('yahoo-finance2', () => ({
  default: class {
    quoteSummary = yf.quoteSummary;
    chart = yf.chart;
  },
}));

const { getStockFundamentals, getPriceHistory, getAnalystRecommendations } = await import('../src/tools/fundamentals.js');

const ctx = { userId: 'u1' };
const expectSchemaRoundTrip = (schema: { parse: (v: unknown) => unknown }, out: unknown) =>
  expect(schema.parse(out)).toEqual(out);

beforeEach(() => {
  yf.quoteSummary.mockReset();
  yf.chart.mockReset();
  vi.useFakeTimers({ now: new Date('2026-12-08T12:00:00Z'), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('get_stock_fundamentals', () => {
  it('maps every field in the old key order (byte-identical JSON)', async () => {
    yf.quoteSummary.mockResolvedValue({
      price: { longName: 'Apple Inc.', shortName: 'Apple', marketCap: 3e12, regularMarketPrice: 200.5 },
      summaryDetail: { trailingPE: 30.1, fiftyTwoWeekHigh: 250, fiftyTwoWeekLow: 150, dividendYield: 0.005 },
      defaultKeyStatistics: { trailingEps: 6.5, beta: 1.2, profitMargins: 0.25 },
      financialData: { totalRevenue: 4e11, debtToEquity: 150 },
      summaryProfile: { sector: 'Technology' },
    });
    const out = await getStockFundamentals.execute({ symbol: ' aapl ' }, ctx);

    expect(yf.quoteSummary).toHaveBeenCalledWith('AAPL', {
      modules: ['price', 'summaryDetail', 'defaultKeyStatistics', 'financialData', 'summaryProfile'],
    });
    expect(JSON.stringify(out)).toBe(
      '{"symbol":"AAPL","name":"Apple Inc.","sector":"Technology","market_cap":3000000000000,"pe_ratio":30.1,' +
        '"eps":6.5,"price":200.5,"52_week_high":250,"52_week_low":150,"beta":1.2,"dividend_yield":0.005,' +
        '"revenue":400000000000,"profit_margin":0.25,"debt_to_equity":150}',
    );
    expectSchemaRoundTrip(getStockFundamentals.outputSchema, out);
  });

  it('falls back to shortName and nulls for missing modules', async () => {
    yf.quoteSummary.mockResolvedValue({ price: { shortName: 'Apple' } });
    const out = await getStockFundamentals.execute({ symbol: 'AAPL' }, ctx);
    expect(out.name).toBe('Apple');
    expect(out.sector).toBeNull();
    expectSchemaRoundTrip(getStockFundamentals.outputSchema, out);
  });

  it('returns the all-null object when Yahoo fails', async () => {
    yf.quoteSummary.mockRejectedValue(new Error('429'));
    const out = await getStockFundamentals.execute({ symbol: 'AAPL' }, ctx);
    expect(JSON.stringify(out)).toBe(
      '{"symbol":"AAPL","name":null,"sector":null,"market_cap":null,"pe_ratio":null,"eps":null,"price":null,' +
        '"52_week_high":null,"52_week_low":null,"beta":null,"dividend_yield":null,"revenue":null,' +
        '"profit_margin":null,"debt_to_equity":null}',
    );
    expectSchemaRoundTrip(getStockFundamentals.outputSchema, out);
  });
});

describe('get_price_history', () => {
  const quote = (day: number, close: number, extra: object = {}) => ({
    date: new Date(`2026-12-0${day}T00:00:00Z`),
    close,
    ...extra,
  });

  it('rounds prices, computes changes and maps data points (byte-identical JSON)', async () => {
    yf.chart.mockResolvedValue({
      quotes: [
        quote(1, 100, { open: 100.123, high: 101.456, low: 99.994, volume: 1000 }),
        quote(2, 110),
        quote(3, 121, { open: 121, high: 121, low: 121, volume: 5 }),
      ],
    });
    const out = await getPriceHistory.execute({ symbol: 'aapl', period: '1mo' }, ctx);

    expect(yf.chart).toHaveBeenCalledWith('AAPL', { period1: expect.any(Date), interval: '1d' });
    expect((yf.chart.mock.calls[0][1].period1 as Date).toISOString().slice(0, 10)).toBe('2026-11-08');
    expect(JSON.stringify(out)).toBe(
      '{"symbol":"AAPL","current_price":121,"price_change_1d":10,"price_change_5d":null,"price_change_1mo":21,' +
        '"data_points":[{"date":"2026-12-01","open":100.12,"high":101.46,"low":99.99,"close":100,"volume":1000},' +
        '{"date":"2026-12-02","open":0,"high":0,"low":0,"close":110,"volume":0},' +
        '{"date":"2026-12-03","open":121,"high":121,"low":121,"close":121,"volume":5}]}',
    );
    expectSchemaRoundTrip(getPriceHistory.outputSchema, out);
  });

  it('keeps only the last 30 data points', async () => {
    yf.chart.mockResolvedValue({
      quotes: Array.from({ length: 35 }, (_, i) => ({ date: new Date(Date.UTC(2026, 9, 1 + i)), close: 100 + i })),
    });
    const out = await getPriceHistory.execute({ symbol: 'AAPL', period: '3mo' }, ctx);
    expect(out.data_points).toHaveLength(30);
    expect(out.data_points[0].close).toBe(105);
  });

  it.each([
    ['1d', '2026-12-06'],
    ['5d', '2026-12-01'],
    ['6mo', '2026-06-08'],
    ['1y', '2025-12-08'],
    ['weird', '2026-11-08'],
  ])('period %s starts on %s', async (period, start) => {
    yf.chart.mockResolvedValue({ quotes: [] });
    await getPriceHistory.execute({ symbol: 'AAPL', period }, ctx);
    expect((yf.chart.mock.calls[0][1].period1 as Date).toISOString().slice(0, 10)).toBe(start);
  });

  it('returns the null shape for no quotes or a Yahoo error, and defaults period to 1mo', async () => {
    const nullShape =
      '{"symbol":"AAPL","current_price":null,"price_change_1d":null,"price_change_5d":null,"price_change_1mo":null,"data_points":[]}';
    yf.chart.mockResolvedValue({ quotes: [] });
    expect(JSON.stringify(await getPriceHistory.execute({ symbol: 'AAPL', period: '1mo' }, ctx))).toBe(nullShape);
    yf.chart.mockRejectedValue(new Error('down'));
    const out = await getPriceHistory.execute({ symbol: 'AAPL', period: '1mo' }, ctx);
    expect(JSON.stringify(out)).toBe(nullShape);
    expectSchemaRoundTrip(getPriceHistory.outputSchema, out);
    expect(getPriceHistory.inputSchema.parse({ symbol: 'AAPL' })).toEqual({ symbol: 'AAPL', period: '1mo' });
  });
});

describe('get_analyst_recommendations', () => {
  it('maps targets and the recommendation trend (byte-identical JSON)', async () => {
    yf.quoteSummary.mockResolvedValue({
      financialData: { targetMeanPrice: 250, targetHighPrice: 300, targetLowPrice: 200, numberOfAnalystOpinions: 40 },
      recommendationTrend: { trend: [{ period: '0m', strongBuy: 10, buy: 20, hold: 5, sell: 1, strongSell: 0, extra: 'x' }] },
    });
    const out = await getAnalystRecommendations.execute({ symbol: 'aapl' }, ctx);

    expect(yf.quoteSummary).toHaveBeenCalledWith('AAPL', { modules: ['financialData', 'recommendationTrend'] });
    expect(JSON.stringify(out)).toBe(
      '{"symbol":"AAPL","recommendations":[{"period":"0m","strongBuy":10,"buy":20,"hold":5,"sell":1,"strongSell":0}],' +
        '"target_price":250,"target_high":300,"target_low":200,"number_of_analysts":40}',
    );
    expectSchemaRoundTrip(getAnalystRecommendations.outputSchema, out);
  });

  it('keeps the defaults when Yahoo fails', async () => {
    yf.quoteSummary.mockRejectedValue(new Error('down'));
    const out = await getAnalystRecommendations.execute({ symbol: 'AAPL' }, ctx);
    expect(JSON.stringify(out)).toBe(
      '{"symbol":"AAPL","recommendations":[],"target_price":null,"target_high":null,"target_low":null,"number_of_analysts":null}',
    );
    expectSchemaRoundTrip(getAnalystRecommendations.outputSchema, out);
  });
});
