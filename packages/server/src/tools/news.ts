import { z } from 'zod';
import { NewsArticleSchema, type NewsArticle } from '@stockwatch/shared';
import { defineTool } from './types.js';

const ArticlesSchema = z.array(NewsArticleSchema);

/** Finnhub items → our article shape (first 10 only). */
function toArticles(raw: unknown[]): NewsArticle[] {
  return raw.slice(0, 10).map((entry) => {
    const item = entry as Record<string, unknown>;
    return {
      headline: (item.headline as string) ?? '',
      summary: (item.summary as string) ?? '',
      source: (item.source as string) ?? '',
      datetime: new Date(((item.datetime as number) ?? 0) * 1000).toISOString(),
      url: (item.url as string) ?? '',
    };
  });
}

async function fetchArticles(url: string): Promise<NewsArticle[]> {
  try {
    const res = await fetch(url);
    const raw: unknown = await res.json();
    return Array.isArray(raw) ? toArticles(raw) : [];
  } catch {
    return [];
  }
}

export const getCompanyNews = defineTool({
  name: 'get_company_news',
  description: 'Get recent news articles for a specific company.',
  inputSchema: z.object({
    symbol: z.string().describe('Stock ticker symbol (e.g. AAPL)'),
    days_back: z.number().default(7).describe('Number of days to look back for news (default 7)'),
  }),
  outputSchema: ArticlesSchema,
  async execute({ symbol, days_back }) {
    if (!symbol?.trim()) return [];

    const end = new Date();
    const start = new Date(end.getTime() - days_back * 24 * 60 * 60 * 1000);
    const from = start.toISOString().split('T')[0];
    const to = end.toISOString().split('T')[0];
    const sym = symbol.toUpperCase().trim();
    const token = process.env.FINNHUB_API_KEY ?? '';

    return fetchArticles(`https://finnhub.io/api/v1/company-news?symbol=${sym}&from=${from}&to=${to}&token=${token}`);
  },
});

export const getMarketNews = defineTool({
  name: 'get_market_news',
  description: 'Get general market news for broader context.',
  inputSchema: z.object({
    category: z.string().default('general').describe('News category (default "general")'),
  }),
  outputSchema: ArticlesSchema,
  async execute({ category }) {
    const token = process.env.FINNHUB_API_KEY ?? '';
    return fetchArticles(`https://finnhub.io/api/v1/news?category=${category}&token=${token}`);
  },
});

export const newsTools = [getCompanyNews, getMarketNews];
