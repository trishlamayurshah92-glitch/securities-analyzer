# Steps 6–7: In-Process Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- **Step 6:** move the 8 tools' code out of the MCP servers into `packages/server/src/tools/`. The servers become thin wrappers, and nothing changes at runtime.
- **Step 7:** the analysis agent calls those tools in-process instead of starting 3 MCP child processes.

**Architecture:**
- `tools/types.ts` defines `AppTool`, which holds a name, description, Zod `inputSchema`, Zod `outputSchema`, and `execute(input, ctx)` returning a plain object. `ctx` is `{ userId }`.
- `tools/mcp.ts` registers `AppTool`s on an `McpServer`, with output `JSON.stringify(result)`.
- `llm/tools.ts` gains `appToolsToAiSdk`.
- The shared timeout and retry code moves from `mcp-client.ts` to `lib/tool-call.ts`, so the MCP path and the in-process path behave the same.

**Tech Stack:** zod 3, `@modelcontextprotocol/sdk` 1.27 (`InMemoryTransport` for tests), `ai@7.1.0` `tool()`, `MockLanguageModelV4`, vitest mocks for `fetch`, `yahoo-finance2` and `lib/vector-store.js`.

**Spec:** `docs/llm-engine-migration/README.md` ("Tools", Steps 6 and 7, Checkpoint E)

**Branch:** `llm-engine-phase-2`, from `main` after the Phase 1 merge (PR #7).

## Global Constraints

- **Tool logic moves unchanged.** The URLs, field mapping, rounding, key order and fallbacks (`[]` and all-null objects on failure) stay as they are. `JSON.stringify(output)` must equal today's MCP text byte for byte.
- **What the MCP servers advertise is unchanged.** `listTools()` from the rebuilt `dist/servers/*.js` must deep-equal the baseline captured before step 6 (names, descriptions, input JSON schemas), saved at `scratchpad/tools-baseline.json`.
- **`userId` comes from `ctx`,** not the environment. The MCP history server passes `{ userId: process.env.ANALYSIS_USER_ID ?? '' }`, as today.
- **The servers keep `import 'dotenv/config'`** and stay runnable with `node dist/servers/*.js`.
- **`FINNHUB_API_KEY` is read when a tool is called,** not when the module loads. The value is the same, and tests can set it.
- **Output schemas:** `outputSchema` describes the output as it is today. It is used for types, tests and Phase 3, not for checking results at runtime.
  - Where a shared schema matches exactly, it's reused: `NewsArticleSchema` and `TrendPointSchema`.
  - Where it doesn't, it's defined locally. `StockFundamentalsSchema` uses `week_52_high`, but the tool returns `52_week_high`. `HistoryMatchSchema` lacks `symbol` and `section`.
- **Step 7, tool limits:** 30 000 ms per tool, covering the retry too (same as `callToolWithTimeout`). One retry after 500 ms, only for network errors (`ECONNRESET` or `fetch failed`).
- **Step 7, tool errors:**
  - A throwing tool reaches the model as an error result that contains the message, and the run continues.
  - Invalid input reaches the model as an error result, and the run continues.
  - Zod defaults (`days_back` 7, `period` `'1mo'`, `top_k` 5, `days` 30, `category` `'general'`) are applied.
- **Step 7, tool access:** analysis hides `store_analysis` (and still adds `submit_stock_analysis`). Chat stays on MCP until step 8.
- **No production files change:** no Dockerfile, workflow or package manifest edits.

## Review Focus

1. **Key order and byte-equality** of every tool's JSON, the most likely silent drift. Each tool test compares `JSON.stringify(execute(...))` with a literal string written from the old code.
2. **An `outputSchema` that silently strips fields.** Every test checks that `outputSchema.parse(out)` deep-equals `out`.
3. **The timeout must cover the retry,** as today: one 30 s budget, not 30 s per attempt. Covered by a test in Task 5.
4. **userId isolation:** `search_history`, `store_analysis` and `get_sentiment_trend` pass `ctx.userId` through to vector-store. Covered by tests in Task 4.
5. **The orchestrator starts no child processes.** Its test asserts `MCPClientManager` is never constructed.

---

### Task 1: `AppTool` type and the MCP adapter

**Files:**
- Create: `src/tools/types.ts` (`ToolContext`, `AppTool`, `defineTool` identity helper)
- Create: `src/tools/mcp.ts` (`registerAppTools(server, tools, ctx)`)
- Test: `tests/tools-mcp.test.ts`

- [ ] **Write failing tests.** They run over `InMemoryTransport` with a fake `AppTool` whose input has `symbol` and `days` (default 7). The cases:
  - `listTools` shows the name, the description, and an input schema with `days` default 7.
  - `callTool` returns `JSON.stringify(output)` as text.
  - Defaults are applied before `execute`.
  - `execute` receives the given ctx.
  - A thrown error gives `isError` with the message as text (today's behaviour).
- [ ] **Run them and see them fail,** then implement, then run them and see them pass.
- [ ] **Commit:** `feat(tools): AppTool type and MCP adapter`

### Task 2: News tools

**Files:** create `src/tools/news.ts` (`getCompanyNews`, `getMarketNews`); test `tests/tools-news.test.ts`

- [ ] **Write failing tests,** with `fetch` stubbed:
  - The Finnhub URL has the upper-cased symbol, `from`/`to` dates `days_back` apart, and the token.
  - The first 10 items are mapped, and the JSON string equals the literal.
  - An empty or blank symbol gives `[]` with no fetch.
  - A non-array response gives `[]`.
  - A `fetch` that throws gives `[]`.
  - The market news URL uses `category`.
  - The `outputSchema` round-trip check passes.
- [ ] **Implement** by moving the logic out of `news-server.ts`, then run the tests and see them pass.
- [ ] **Commit:** `feat(tools): news tools in-process`

### Task 3: Fundamentals tools

**Files:** create `src/tools/fundamentals.ts` (`getStockFundamentals`, `getPriceHistory`, `getAnalystRecommendations`, plus `periodToStartDate`); test `tests/tools-fundamentals.test.ts`, which mocks `yahoo-finance2` with a fake class exposing `quoteSummary` and `chart`.

- [ ] **Write failing tests:**
  - **Fundamentals:**
    - all fields map in today's key order, `52_week_high` included
    - longName falls back to shortName
    - an error gives the all-null object
  - **Price history:**
    - rounding and percentage changes
    - `data_points` holds the last 30
    - empty quotes and errors give the null shape
    - the `period` default is `1mo`
  - **Analyst recommendations:**
    - targets and the trend map
    - an error leaves the defaults
  - The `outputSchema` round-trip check passes for each.
- [ ] **Implement** by moving the logic, then run the tests and see them pass.
- [ ] **Commit:** `feat(tools): fundamentals tools in-process`

### Task 4: History tools and `allTools`

**Files:** create `src/tools/history.ts` and `src/tools/index.ts` (`allTools`, in the order news, fundamentals, history); test `tests/tools-history.test.ts`, which mocks `../src/lib/vector-store.js`.

- [ ] **Write failing tests:**
  - `search_history` calls `searchHistory(ctx.userId, symbol, query, top_k, section ?? null)`, with `top_k` defaulting to 5.
  - `store_analysis` calls `storeAnalysis(ctx.userId, …)` with the same extra-fields object as today.
  - `get_sentiment_trend` calls `getSentimentTrend(ctx.userId, symbol, days)`, with `days` defaulting to 30.
  - Outputs are passed through unchanged, and the `outputSchema` round-trip check passes.
  - `allTools` names equal the 8 baseline names in order.
- [ ] **Implement,** then run the tests and see them pass.
- [ ] **Commit:** `feat(tools): history tools in-process and allTools`

### Task 5: The MCP servers become thin wrappers (end of step 6)

**Files:** modify `src/servers/news-server.ts`, `fundamentals-server.ts` and `history-server.ts`. Each one: `dotenv/config`, a new `McpServer` (same name and version), `registerAppTools(server, <its tools>, ctx)`, then connect over stdio.

- [ ] **Rewrite the three servers.**
- [ ] **Verify:**
  - `npm run build && npm test` pass.
  - `list-tools` against the rebuilt `dist/servers` deep-equals `tools-baseline.json`.
  - A CLI analysis still runs: `cd packages/server; npm run cli -- --symbols AAPL --format markdown`, still over MCP.
- [ ] **Commit:** `refactor: MCP servers wrap the in-process tools`

### Task 6: `appToolsToAiSdk` and the shared timeout and retry

**Files:**
- Create: `src/lib/tool-call.ts` with `callWithTimeout(name, fn, timeoutMs)`. One timeout covers the whole call, and `withRetry` retries once on network errors. `ToolTimeoutError` message: `Tool "<name>" timed out after <ms>ms`.
- Modify: `src/agent/mcp-client.ts` (`callToolWithTimeout` uses `callWithTimeout`)
- Modify: `src/llm/tools.ts` (add `appToolsToAiSdk(tools, { userId, exclude?, timeoutMs, getIteration? })`) and `src/llm/index.ts`
- Test: `tests/tool-call.test.ts` and `tests/llm-tools.test.ts` (new describe block)

- [ ] **Write failing tests:**
  - **`callWithTimeout`:**
    - returns the result
    - times out with `ToolTimeoutError`
    - retries once on `fetch failed` and succeeds
    - doesn't retry other errors
    - the timeout covers the retry: the first try fails with a network error at 20 ms, the retry hangs, `timeoutMs` is 50, so it rejects by about 60 ms, not 70+.
  - **`appToolsToAiSdk`, through `runAgent` with `MockLanguageModelV4`:**
    - the model's tool call reaches `execute` with defaults applied and `ctx.userId`
    - the result object reaches the model as JSON equal to today's text
    - `exclude` works
    - a throwing tool means the 2nd model call's prompt contains the message, and the run completes
    - invalid input means the 2nd prompt contains an error for that tool, and the run completes
    - `tool_call`, `tool_done` and `tool_error` are logged
- [ ] **Implement,** then run the tests (including `mcp-client.test.ts`) and see them pass.
- [ ] **Commit:** `feat(llm): run AppTools in-process (appToolsToAiSdk)`

### Task 7: Analysis on in-process tools (step 7)

**Files:**
- Modify: `src/agent/orchestrator.ts`
  - Drop `MCPClientManager`, the `SERVERS_DIR` and `setup`'s server spawning.
  - The constructor option becomes `tools?: AppTool[]` (default `allTools`).
  - `analyzeWatchlist` uses `appToolsToAiSdk(this.tools, { userId: this.userId, exclude: ['store_analysis'], timeoutMs: 30_000, getIteration })`.
  - `setup()` only resolves the model, and `cleanup()` is a no-op. Both are kept for `analysis-service`.
- Modify: `tests/orchestrator.test.ts` and `tests/orchestrator-structured.test.ts`. They use fake `AppTool`s instead of the mocked MCP client, and every existing case is kept.

- [ ] **Write the failing changes to the tests:**
  - `does not start MCP servers` (the `MCPClientManager` mock is never constructed)
  - `passes userId to tools`
  - `hides store_analysis`
  - all existing cases ported
- [ ] **Implement,** then run the tests and see them pass. Then `npm run build && npm test`.
- [ ] **Real smoke run:** `cd packages/server; npm run cli -- --symbols AAPL --format markdown` gives a report, `structured_analysis_captured`, and no `*-server.js` child processes.
- [ ] **Commit:** `feat: analysis agent runs tools in-process`

## 🛑 Checkpoint E (stop and hand over)

Test list (README): the same checks as B, analysis starts faster, and no `news-server`, `fundamentals-server` or `history-server` processes while it runs. Do not start step 8 until the user gives the go-ahead.
