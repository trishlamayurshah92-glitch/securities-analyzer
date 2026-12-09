import { z } from 'zod';
import { HistoryMatchSchema, TrendPointSchema } from '@stockwatch/shared';
import { searchHistory, storeAnalysis, getSentimentTrend } from '../lib/vector-store.js';
import { defineTool } from './types.js';

// vector-store's matches also carry symbol and section, which the shared schema leaves out.
const HistoryMatchesSchema = z.array(
  HistoryMatchSchema.extend({ symbol: z.string(), section: z.string().nullable() }),
);

export const searchHistoryTool = defineTool({
  name: 'search_history',
  description: 'Search past analyses for a stock using semantic search. Use the optional section parameter to retrieve only a specific section (e.g. "risks", "valuation", "conclusion").',
  inputSchema: z.object({
    symbol: z.string().describe('Stock ticker symbol to filter results'),
    query: z.string().describe('Natural language search query'),
    top_k: z.number().default(5).describe('Number of results to return (default 5)'),
    section: z
      .enum(['summary', 'bull_case', 'bear_case', 'risks', 'catalysts', 'valuation', 'conclusion'])
      .optional()
      .describe('Filter results to a specific section of the analysis'),
  }),
  outputSchema: HistoryMatchesSchema,
  async execute({ symbol, query, top_k, section }, ctx) {
    return searchHistory(ctx.userId, symbol, query, top_k, section ?? null);
  },
});

export const storeAnalysisTool = defineTool({
  name: 'store_analysis',
  description: 'Store an analysis in the history database for future reference.',
  inputSchema: z.object({
    symbol: z.string().describe('Stock ticker symbol'),
    analysis_text: z.string().describe('The full analysis text to store'),
    sentiment: z.string().describe('Sentiment label (Bullish, Bearish, Neutral, Mixed)'),
    price: z.number().optional().describe('Current stock price at time of analysis'),
    company_name: z.string().optional().describe('Company full name'),
    pe_ratio: z.number().optional().describe('Price-to-earnings ratio'),
    market_cap: z.number().optional().describe('Market capitalization in dollars'),
    beta: z.number().optional().describe('Beta (market sensitivity)'),
    week_52_high: z.number().optional().describe('52-week high price'),
    week_52_low: z.number().optional().describe('52-week low price'),
    dividend_yield: z.number().optional().describe('Dividend yield as a decimal'),
  }),
  outputSchema: z.object({ status: z.string(), id: z.string().optional(), message: z.string().optional() }),
  async execute(
    { symbol, analysis_text, sentiment, price, company_name, pe_ratio, market_cap, beta, week_52_high, week_52_low, dividend_yield },
    ctx,
  ) {
    return storeAnalysis(ctx.userId, symbol, analysis_text, sentiment, price, {
      company_name, pe_ratio, market_cap, beta, week_52_high, week_52_low, dividend_yield,
    });
  },
});

export const getSentimentTrendTool = defineTool({
  name: 'get_sentiment_trend',
  description: 'Get historical sentiment scores to show trends over time.',
  inputSchema: z.object({
    symbol: z.string().describe('Stock ticker symbol'),
    days: z.number().default(30).describe('Number of days to look back (default 30)'),
  }),
  outputSchema: z.array(TrendPointSchema),
  async execute({ symbol, days }, ctx) {
    return getSentimentTrend(ctx.userId, symbol, days);
  },
});

export const historyTools = [searchHistoryTool, storeAnalysisTool, getSentimentTrendTool];
