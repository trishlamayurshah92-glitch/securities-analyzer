import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getCompanyNews, getMarketNews } from '../src/tools/news.js';

const ctx = { userId: 'u1' };
const fetchMock = vi.fn();

function respondWith(body: unknown) {
  fetchMock.mockResolvedValue({ json: async () => body });
}

const item = (n: number) => ({ headline: `H${n}`, summary: `S${n}`, source: 'Reuters', datetime: n, url: `https://x/${n}` });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-08T12:00:00Z'), toFake: ['Date'] });
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  process.env.FINNHUB_API_KEY = 'fk';
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Checks the output schema describes the output exactly (no stripped fields). */
function expectSchemaRoundTrip(schema: { parse: (v: unknown) => unknown }, out: unknown) {
  expect(schema.parse(out)).toEqual(out);
}

describe('get_company_news', () => {
  it('calls Finnhub with the upper-cased symbol, the date range and the key', async () => {
    respondWith([]);
    await getCompanyNews.execute({ symbol: ' aapl ', days_back: 3 }, ctx);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://finnhub.io/api/v1/company-news?symbol=AAPL&from=2026-12-05&to=2026-12-08&token=fk',
    );
  });

  it('maps the first 10 articles, byte-identical to the old server output', async () => {
    respondWith([{ headline: 'H', summary: 'S', source: 'Reuters', datetime: 1, url: 'https://x' }, {}, ...Array.from({ length: 10 }, (_, i) => item(i))]);
    const out = await getCompanyNews.execute({ symbol: 'AAPL', days_back: 7 }, ctx);

    expect(out).toHaveLength(10);
    expect(JSON.stringify(out.slice(0, 2))).toBe(
      '[{"headline":"H","summary":"S","source":"Reuters","datetime":"1970-01-01T00:00:01.000Z","url":"https://x"},' +
        '{"headline":"","summary":"","source":"","datetime":"1970-01-01T00:00:00.000Z","url":""}]',
    );
    expectSchemaRoundTrip(getCompanyNews.outputSchema, out);
  });

  it('returns [] for a blank symbol without calling Finnhub', async () => {
    expect(await getCompanyNews.execute({ symbol: '  ', days_back: 7 }, ctx)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] when Finnhub does not return an array', async () => {
    respondWith({ error: 'limit' });
    expect(await getCompanyNews.execute({ symbol: 'AAPL', days_back: 7 }, ctx)).toEqual([]);
  });

  it('returns [] when fetch throws', async () => {
    fetchMock.mockRejectedValue(new Error('fetch failed'));
    expect(await getCompanyNews.execute({ symbol: 'AAPL', days_back: 7 }, ctx)).toEqual([]);
  });

  it('defaults days_back to 7', () => {
    expect(getCompanyNews.inputSchema.parse({ symbol: 'AAPL' })).toEqual({ symbol: 'AAPL', days_back: 7 });
  });
});

describe('get_market_news', () => {
  it('calls Finnhub with the category and maps articles', async () => {
    respondWith([item(5)]);
    const out = await getMarketNews.execute({ category: 'forex' }, ctx);

    expect(fetchMock).toHaveBeenCalledWith('https://finnhub.io/api/v1/news?category=forex&token=fk');
    expect(JSON.stringify(out)).toBe(
      '[{"headline":"H5","summary":"S5","source":"Reuters","datetime":"1970-01-01T00:00:05.000Z","url":"https://x/5"}]',
    );
    expectSchemaRoundTrip(getMarketNews.outputSchema, out);
  });

  it('returns [] on a non-array response or a fetch error, and defaults category to general', async () => {
    respondWith('nope');
    expect(await getMarketNews.execute({ category: 'general' }, ctx)).toEqual([]);
    fetchMock.mockRejectedValue(new Error('boom'));
    expect(await getMarketNews.execute({ category: 'general' }, ctx)).toEqual([]);
    expect(getMarketNews.inputSchema.parse({})).toEqual({ category: 'general' });
  });
});
