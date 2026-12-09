import { describe, it, expect, vi, beforeEach } from 'vitest';

// Real LangChain PGVectorStore code runs; only Postgres, the embedding API and Prisma are faked.
const pgQuery = vi.hoisted(() => vi.fn());
vi.mock('pg', () => ({
  default: {
    Pool: class {
      query = pgQuery;
    },
  },
}));
vi.mock('@langchain/google-genai', () => ({
  GoogleGenerativeAIEmbeddings: class {
    embedQuery = async () => [1, 0, 0];
    embedDocuments = async (texts: string[]) => texts.map(() => [1, 0, 0]);
  },
}));
vi.mock('../src/lib/db.js', () => ({ prisma: {} }));

const { searchHistoryBroadQuery } = await import('../src/lib/vector-store.js');

const row = {
  id: 7,
  text: 'Strong quarter, services growing.',
  embedding: '[1,0,0]',
  metadata: {
    userId: 'user-42', symbol: 'AAPL', section: 'summary', sentiment: 'Bullish', price: 200,
    createdAt: '2026-12-01T00:00:00.000Z', companyName: 'Apple Inc.',
  },
  _distance: 0.12,
};

beforeEach(() => {
  pgQuery.mockReset();
});

describe('searchHistoryBroadQuery (chat history context)', () => {
  it('queries the real "AnalysisEmbedding" table (quoted, so Postgres keeps the case)', async () => {
    pgQuery.mockResolvedValue({ rows: [] });
    await searchHistoryBroadQuery('user-42', 'how is apple doing', 6);

    const sql = String(pgQuery.mock.calls[0][0]);
    expect(sql).toContain('FROM "public"."AnalysisEmbedding"');
  });

  it("only searches the signed-in user's embeddings", async () => {
    pgQuery.mockResolvedValue({ rows: [] });
    await searchHistoryBroadQuery('user-42', 'how is apple doing', 6);

    const [sql, params] = pgQuery.mock.calls[0];
    expect(String(sql)).toMatch(/metadata->>'userId' = \$3/);
    expect(params[2]).toBe('user-42');
  });

  it('maps matches to history context blocks', async () => {
    pgQuery.mockResolvedValue({ rows: [{ ...row, metadata: { ...row.metadata } }] });
    const matches = await searchHistoryBroadQuery('user-42', 'how is apple doing', 6);

    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      symbol: 'AAPL',
      section: 'summary',
      date: '2026-12-01T00:00:00.000Z',
      sentiment: 'Bullish',
      price: 200,
      text: 'Strong quarter, services growing.',
      company_name: 'Apple Inc.',
    });
  });

  it('returns [] instead of failing chat when the database errors', async () => {
    pgQuery.mockRejectedValue(new Error('connection refused'));
    await expect(searchHistoryBroadQuery('user-42', 'q', 6)).resolves.toEqual([]);
  });
});
