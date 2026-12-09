# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Install all workspace dependencies
npm install

# Generate Prisma client + build everything (shared + server) — required before running dev or CLI
npm run build

# Run web backend (port 8001)
npm run dev

# Run frontend dev server (port 5173, proxies /api to 8001)
cd frontend && npm run dev

# Build frontend
cd frontend && npm run build

# Run CLI
npm run cli -- --help
npm run cli -- --symbols AAPL NVDA --format terminal
npm run cli -- --watchlist watchlist.json --format markdown --output report.md

# Run tests
npm test

# Run a single test file
npx vitest run packages/server/tests/orchestrator.test.ts

# Run tests matching a pattern
npx vitest run --reporter=verbose -t "pattern"
```

## Architecture

TypeScript/Node.js monorepo using npm workspaces. An LLM agent calls in-process tools to gather data, then produces a synthesized report. Chat uses the same engine and tools.

### Monorepo structure

```
packages/shared/    — @stockwatch/shared: Zod schemas + inferred types
packages/server/    — @stockwatch/server: Express API + LLM engine + tools + orchestrator + CLI (+ optional MCP servers)
frontend/           — React + TypeScript + Tailwind CSS + Vite
```

### Data flow

```
CLI (cli/) or Web API (web/) → AnalysisService (services/) → StockAnalysisOrchestrator (agent/)
    → shared LLM engine (llm/, Vercel AI SDK) runs the tool loop until done, calling in-process tools (tools/):
        1. tools/news.ts (Finnhub REST API) — company/market news
        2. tools/fundamentals.ts (yahoo-finance2) — price, fundamentals, analyst recs
        3. tools/history.ts (pgvector via lib/vector-store.ts) — past analyses for the signed-in user
    → Final report returned as markdown string
Chat (web/routes/chat.ts) → streamAgent with the same tools → SSE to the browser
```

**Important**: you must run `npm run build` before `npm run dev` or `npm run cli` (both run compiled JS from `dist/`). The build script also runs `prisma generate` to update the Prisma client.

### Tools (`packages/server/src/tools/`)

Each tool is an `AppTool` (`tools/types.ts`): name, description, Zod `inputSchema`, Zod `outputSchema` (describes the returned object; not enforced at runtime) and `execute(input, ctx)`, where `ctx.userId` scopes the history tools to one user. `tools/index.ts` exports `allTools` (8 tools):
- **news**: `get_company_news`, `get_market_news`
- **fundamentals**: `get_stock_fundamentals`, `get_price_history`, `get_analyst_recommendations`
- **history**: `search_history`, `store_analysis`, `get_sentiment_trend`

Analysis hides `store_analysis`; chat has all 8.

### Shared LLM engine (`packages/server/src/llm/`)

Both agents (the analysis orchestrator and the chat route) run on one engine built on the Vercel AI SDK (`ai` package). Design and migration plan: `docs/llm-engine-migration/README.md`.

- `provider.ts`: `getLanguageModel(MODEL)` picks the provider from the model name.
  - `claude-*` uses `@ai-sdk/anthropic`, or Claude on Vertex AI (`@ai-sdk/google-vertex`) when `GCP_PROJECT` is set.
  - `gemini-*` uses Google's OpenAI-compatible endpoint (`@ai-sdk/openai-compatible`).
  - Anything else uses `@ai-sdk/openai` Chat Completions (Groq etc. via `OPENAI_BASE_URL`).
  - The default model is `gemini-2.5-flash`.
- `engine.ts`: `runAgent` (analysis, `generateText`) and `streamAgent` (chat, `streamText`).
  - Both run with no automatic retries, one tool at a time, a step limit and an overall timeout.
  - Both map provider failures to `LLMProviderError` and log `llm_run_start` / `llm_run_done` with `engine: ai-sdk`.
- `tools.ts`: `appToolsToAiSdk(tools, { userId, exclude, timeoutMs })` exposes `AppTool`s to the AI SDK.
  - Input is validated against the Zod schema, with defaults applied.
  - Each call has a 30s limit with one retry on network errors (`lib/tool-call.ts`).
  - A tool that throws or times out reaches the model as an error result, and the run continues.
- The analysis agent adds `submit_stock_analysis` (`agent/tool-schemas.ts`) to capture structured data per stock.
- Tests use `MockLanguageModelV4` from `ai/test`. AI SDK package versions are pinned exactly.

### MCP servers

The app does not use MCP itself. `src/servers/{news,fundamentals,history}-server.ts` are thin, optional wrappers for outside MCP clients.
- They register the same `AppTool`s with `McpServer` + `StdioServerTransport` (`tools/mcp.ts`) and return each result as JSON text.
- Run one with `node packages/server/dist/servers/news-server.js`.
- The history server takes its user from `ANALYSIS_USER_ID`.
- A guard test (`tests/no-mcp-client.test.ts`) keeps `@modelcontextprotocol/sdk` out of everything except `servers/` and `tools/mcp.ts`.

### Database layer

Prisma + PostgreSQL with the `pgvector` extension. Two main models:
- `AnalysisSnapshot` — stores full report text + parsed fundamentals (price, P/E, market cap, etc.) per user/symbol
- `AnalysisEmbedding` — stores `vector(768)` embeddings (via Gemini `gemini-embedding-001`) chunked by report section

After schema changes: `npx prisma migrate dev` (inside `packages/server/`). The `packages/server/src/lib/vector-store.ts` handles both raw Prisma `$queryRaw` cosine similarity search and a LangChain `PGVectorStore` MMR retriever for broader queries.

`packages/server/src/lib/parse-snapshot.ts` parses fundamentals out of the markdown report text (regex-based table extraction) to populate `AnalysisSnapshot` columns.

### Authentication

All `/api` routes (except search) use `requireAuth` middleware (`packages/server/src/web/middleware/auth.ts`), which validates a Supabase JWT and attaches `req.userId`. The frontend must send `Authorization: Bearer <token>` headers.

### Web layer

Express app (`packages/server/src/web/app.ts`) with routers under `/api/`: `watchlist` (CRUD on Prisma `WatchlistItem`), `analyze` (runs the orchestrator + stores results), `history` (queries Prisma/pgvector), `chat` (SSE streaming agentic chat), `news` (Finnhub news proxy), `search` (ticker search). Serves the React frontend's built assets from `frontend/dist/` in production. Dev mode: Vite on port 5173 proxies `/api` to backend on port 8001.

### Frontend

React + TypeScript + Tailwind CSS + Vite. Pages: WatchlistPage, AnalysisPage, HistoryPage. Imports shared types from `@stockwatch/shared`. Uses react-router-dom for routing, recharts for charts, react-markdown for rendering reports.

### Testing

Uses Vitest. Run with `npm test` from root or `npx vitest run` from `packages/server/`. Test files are in `packages/server/tests/`.

## Key files

- `watchlist.json` — default stock watchlist (array of `{"symbol": "..."}` objects)
- `packages/shared/src/schemas.ts` — Zod schemas: `NewsArticle`, `StockFundamentals`, `StockAnalysis`, `AnalysisResult`, `Sentiment`, etc.
- `packages/server/src/agent/prompts.ts` — system prompt defining the LLM's analysis workflow and report format
- `packages/server/src/agent/orchestrator.ts` — analysis agent (builds the tools and prompt, calls `runAgent`)
- `packages/server/src/llm/` — shared LLM engine (provider selection, tool loop, tool adapter)
- `packages/server/src/tools/` — the 8 in-process tools (`allTools`) and the optional MCP wrapper
- `packages/server/src/lib/vector-store.ts` — pgvector history storage and search (used by the history tools and Express routes)
- `.env` — API keys and config:
  - `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `FINNHUB_API_KEY`, `PINECONE_API_KEY`
  - `DATABASE_URL` — PostgreSQL connection string (requires `pgvector` extension enabled)
  - `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` — used by auth middleware to validate JWT tokens
  - `MODEL` — LLM model name (default: `gemini-2.5-flash`); determines provider (see `llm/provider.ts`)
  - `PORT` — optional, default 8001
  - `GCP_PROJECT` — optional; if set, Claude models run on Vertex AI (optional `GCP_REGION`, default `us-central1`)
  - `OPENAI_BASE_URL` — optional; override for OpenAI-compatible endpoints (Groq, etc.)
