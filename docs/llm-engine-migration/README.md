# LLM Engine Migration (Vercel AI SDK)

Status: **proposed** · Last updated: 2026-12-03

## Why

The two LLM agents in the app are hand-written, and each one is written twice:

| Agent | File | Today |
|-------|------|-------|
| Analysis | `packages/server/src/agent/orchestrator.ts` | Separate Anthropic and OpenAI loops (~380 lines): message bookkeeping, tool dispatch, step limit, timeout |
| Chat | `packages/server/src/web/routes/chat.ts` | Its own Anthropic and OpenAI loops plus its own client setup |

Because each agent creates its own clients and runs its own loop, the two have drifted apart. Chat ignores
`GCP_PROJECT` (Vertex), fakes streaming on Gemini by chunking the final text, and has no step limit or
timeout.

**Goal:** one shared **LLM engine** that every feature uses, built on the
[Vercel AI SDK](https://ai-sdk.dev). The project stays 100% TypeScript.

## Goals / non-goals

**Goals**
- A single module (`packages/server/src/llm/`) owns provider selection, the tool loop, limits, error mapping and logging.
- Analysis and chat both run on it. Future LLM features get all of that for free.
- Nothing changes for the user: API routes, response shapes, SSE event types and the frontend stay as they are.
- Each step is a small change that leaves the app working and the tests green.

**Non-goals (for now)**
- **Embeddings** (`lib/vector-store.ts`, both the direct Google SDK path and the LangChain `PGVectorStore` retriever). These stay as they are and get revisited later.
- MCP servers (`servers/*.ts`). They are kept and stay runnable for any outside client. Phase 2 turns them into thin wrappers around shared tool code.
- The AI SDK's own MCP client. It is not used.
- Prompt changes. The analysis and chat prompts stay word-for-word.

**Anti-goals (a failure even if it "works")**
- The friendly provider-error messages (quota, rate limit, auth, unavailable) regress to the generic error.
- Analysis report text drifts enough to break `parse-snapshot.ts` table parsing.
- The frontend has to change.

## Cost

- **Money:** none. `ai` and `@ai-sdk/*` are free, open-source npm packages and need no Vercel account or hosting. They run on the existing Cloud Run service. LLM bills are unchanged: we still call Gemini and Anthropic directly with the same keys.
- **Engineering:** we rewrite the orchestrator and chat loops, plus the three test files that mock the Anthropic and OpenAI SDKs directly (`orchestrator.test.ts`, `orchestrator-structured.test.ts`, `chat.test.ts`, ~1,070 lines). Tests move to the AI SDK's `MockLanguageModelV4` (from `ai/test`).
- **Runtime:** AI SDK v7 requires **Node >= 22**. The Dockerfile uses `node:20-alpine`, so it must be bumped first. Local development is already on Node 24.

## Approaches considered

1. **One shared engine, built on the AI SDK. Chosen.** Analysis and chat both call it. In phase 1 the existing `MCPClientManager` tools are wrapped as AI SDK tools. In phase 2 the tools run inside the main server process (see "Tools" below).
2. **Migrate each agent separately, with no shared engine.** Rejected: the two would drift again, as they already have.
3. **Also replace `MCPClientManager` with the AI SDK's MCP client.** Rejected: that client is still experimental, and we would lose our per-tool timeout and retry handling.
4. **Pydantic AI (Python).** Rejected: it would add a second language and runtime and need a Pydantic copy of the Zod schemas. We are staying in TypeScript.

## Design

```
packages/server/src/llm/
  provider.ts   getLanguageModel(modelName?) -> LanguageModel   (reads MODEL, GCP_PROJECT, keys)
  tools.ts      mcpToolsToAiSdk(manager, { exclude, timeoutMs }) -> ToolSet
  engine.ts     run(opts)    -> { text, steps }   // non-streaming (analysis)
                stream(opts) -> Promise<void>     // streaming with callbacks (chat)
  index.ts      re-exports
```

Usage sketch:

```ts
const result = await engine.run({
  system: SYSTEM_PROMPT, messages, tools,
  maxSteps: 30, timeoutMs: 10 * 60_000, maxOutputTokens: 8192,
});

await engine.stream({
  system, messages, tools, maxOutputTokens: 4096,
  onToken: (t) => sendEvent(res, { type: 'token', content: t }),
  onToolStart: (name) => sendEvent(res, { type: 'tool_start', name }),
  onToolDone:  (name) => sendEvent(res, { type: 'tool_done', name }),
});
```

### Provider selection (`provider.ts`)

The same rules as today, now in one place for both agents:

| `MODEL` | Provider |
|---------|----------|
| `claude-*` with `GCP_PROJECT` set | `@ai-sdk/google-vertex/anthropic` (`GCP_REGION`, default `us-central1`) |
| `claude-*` | `@ai-sdk/anthropic` (`ANTHROPIC_API_KEY`) |
| `gemini-*` | `@ai-sdk/openai-compatible` pointed at Google's OpenAI-compatible endpoint (`OPENAI_BASE_URL` override honoured, `GEMINI_API_KEY`). This is the **same endpoint as today**, to avoid output drift. |
| anything else | `@ai-sdk/openai-compatible`, or `@ai-sdk/openai` when `OPENAI_BASE_URL` is unset (`OPENAI_API_KEY`) |

A missing key throws `ConfigError`, as it does today.

### Parity settings: behaviour we keep exactly as today

| Behaviour today | How the engine keeps it |
|-----------------|-------------------------|
| No automatic retries on LLM calls | `maxRetries: 0`. The AI SDK defaults to 2 retries. |
| Tool calls run one at a time | `toolCallConcurrency: 1`. The AI SDK defaults to unlimited, and parallel calls could burst Finnhub's rate limit. |
| Exceeding 30 steps throws `ToolLoopError` | `stopWhen: isStepCount(maxSteps)`. If the last step still ended in `tool-calls`, throw `ToolLoopError`. |
| 10-minute overall timeout throws `AnalysisTimeoutError` | `AbortSignal.timeout(timeoutMs)`. Map the abort to `AnalysisTimeoutError`. |
| 30s per-tool timeout and one network retry | Tool `execute` calls `mcpManager.callToolWithTimeout(...)`. No change. |
| A tool error is fed back to the model as `"Error: ..."` | Tool `execute` catches and returns the error string, so the loop continues. |
| `max_tokens` 8192 (analysis) / 4096 (chat) | `maxOutputTokens` per call. |
| `store_analysis` hidden from the analysis agent | `mcpToolsToAiSdk(manager, { exclude: ['store_analysis', 'submit_stock_analysis'] })` |
| Logs `tool_call`, `tool_done`, `tool_error`, `llm_provider_error` | Emitted by the engine with the same event names and fields. |
| Friendly provider errors | `classifyProviderError` also reads `statusCode` (the AI SDK's `APICallError`) and unwraps `RetryError` / `cause`. |

### `submit_stock_analysis`

It stays a tool and is **not** replaced by the AI SDK's structured `output`. The report is markdown plus one
structured object per stock, and `output` returns a single final object.

To keep today's behaviour, where an invalid payload is recorded as `null` and the model still gets
`{"status":"ok"}`, the tool is declared with `jsonSchema(zodToJsonSchema(...))`, **not** with the Zod schema
directly. Otherwise the AI SDK would reject the bad input and send a validation error back to the model.
`execute` runs `StructuredStockAnalysisV1Schema.safeParse` and stores the result, exactly as today.

### Deliberate behaviour changes (chat only)

These happen because chat moves onto the shared engine. They are fixes, not regressions:

1. **Chat streams for real on every provider.** The fake 20-character chunking on Gemini goes away. The SSE event types are unchanged.
2. **Chat respects `GCP_PROJECT` and uses Vertex for Claude**, like analysis already does.
   ⚠️ In production `GCP_PROJECT` is always set, so if `MODEL` is ever `claude-*`, chat will call Vertex. The runtime service account needs Vertex AI access.
3. **Chat gets a step limit (30) and a timeout (5 min).** It currently has neither. If either is hit, chat sends the existing SSE `error` event.

### Tools

**Today:**
- There are 8 tools in 3 MCP servers. Each server is a separate Node process, talked to over stdio.
  - news: `get_company_news`, `get_market_news`
  - fundamentals: `get_stock_fundamentals`, `get_price_history`, `get_analyst_recommendations`
  - history: `search_history`, `store_analysis`, `get_sentiment_trend`
- The analysis agent also has the internal `submit_stock_analysis` tool.
- **Every chat message and every analysis run starts 3 new Node processes** and shuts them down afterwards (`createUserMCPManager`, `StockAnalysisOrchestrator.setup`). This happens because the history server reads the user from the `ANALYSIS_USER_ID` environment variable, which is fixed when the process starts.
- The tools themselves are thin: a Zod input schema plus a call to code that already runs inside the main server (`fetch` to Finnhub, `yahoo-finance2`, `lib/vector-store.ts`).

**Decision (option 2): run the tools inside the main server process, and keep MCP as a thin wrapper.**

```
packages/server/src/tools/
  types.ts          AppTool = { name, description, inputSchema: z.ZodObject, outputSchema: z.ZodType,
                                execute(input, ctx) -> Promise<output object> }
                    ctx = { userId: string }
  news.ts           get_company_news, get_market_news
  fundamentals.ts   get_stock_fundamentals, get_price_history, get_analyst_recommendations
  history.ts        search_history, store_analysis, get_sentiment_trend   (userId comes from ctx, not the environment)
  index.ts          allTools: AppTool[]

packages/server/src/servers/*.ts     register the same AppTools with McpServer (no duplicated logic)
packages/server/src/llm/tools.ts     appToolsToAiSdk(allTools, { userId, exclude, timeoutMs }) -> ToolSet
```

- **Same output, now typed.** `execute` returns a plain object, described by `outputSchema`, instead of a JSON string. The model receives that object as JSON, identical in content to today's tool results. The MCP wrappers `JSON.stringify` it, so outside MCP clients also see the same text as today. `outputSchema` is what lets Phase 3 (code mode) give the model typed tool APIs.
- **Same limits.** The 30s per-tool timeout and the one retry on network errors (`withRetry` in `mcp-client.ts`) move into `llm/tools.ts`.
- **Same error handling.** A tool error never ends the run. It reaches the model as an error result that contains the error message, so the model can carry on, as today. Because the output is now typed, the error can't be returned as an `"Error: ..."` string. Instead the wrapper rethrows it and the AI SDK reports it as a tool error. Step 7 adds a test that checks the model receives the message.
- **Same input validation.** Tools are declared with their Zod schema through the AI SDK's `tool()`. Defaults such as `days_back = 7` still apply, and invalid input is reported back to the model as an error, as the MCP server does today.
- **Same tool access.** Analysis hides `store_analysis`. Chat keeps all 8 tools, `store_analysis` included.
- **No child processes.** The app no longer spawns any processes per request. The MCP servers stay buildable and runnable (`node dist/servers/*.js`) for outside MCP clients, and pass `{ userId: process.env.ANALYSIS_USER_ID }` as their context.

## Migration steps

Each step is one small PR. It must leave `npm run build` and `npm test` green and the app working.

**Phase 1** (steps 0–5) moves the agents onto the engine, with the tools still behind MCP.
**Phase 2** (steps 6–9) moves the tools into the main server process.
**Phase 3** (steps 10–12) is an optional trial of code mode for the analysis agent.

### Plan at a glance

| Step | Change | User-visible change | Stop for testing? |
|------|--------|---------------------|-------------------|
| **Phase 1: agents onto one engine** | | | |
| 0 | Node 20 → 22 in Docker | none | 🛑 **Checkpoint A** |
| 1 | Error classifier understands AI SDK errors | none | no (automated tests) |
| 2 | Add `llm/` engine, not used yet | none | no (automated tests) |
| 3 | Analysis agent uses the engine | none | 🛑 **Checkpoint B** |
| 4 | Chat agent uses the engine | Gemini chat streams for real | 🛑 **Checkpoint C** |
| 5 | Remove old SDKs, update `CLAUDE.md` | none | 🛑 **Checkpoint D** (end of Phase 1) |
| **Phase 2: tools run in-process** | | | |
| 6 | Move tool code into `tools/` with `outputSchema`; MCP servers wrap it | none | no (automated tests) |
| 7 | Analysis calls tools directly (no child processes) | faster start | 🛑 **Checkpoint E** |
| 8 | Chat calls tools directly | faster chat start | 🛑 **Checkpoint F** |
| 9 | Delete MCP client code | none | 🛑 **Checkpoint G** (end of Phase 2) |
| **Phase 3: code mode trial (optional)** | | | |
| 10 | Code mode for analysis behind `ANALYSIS_CODE_MODE` (off) | none while off | 🛑 **Checkpoint H** |
| 11 | Compare on vs off, results table | none | 🛑 **Checkpoint I** (review results together) |
| 12 | Keep (on by default) or remove | depends on decision | done |

**How the checkpoints work.** At every 🛑, work stops. I post a short "what changed and how to test it"
note and wait for your go-ahead before the next step. Steps without a checkpoint are verified by
`npm run build` and `npm test`, and I continue straight on to the next step.

### Where to test

All checkpoints are tested **locally**. There is no staging environment: `deploy.yml` deploys to production
Cloud Run on every push to `main`. Production only changes when a phase is merged, at checkpoints D and G.

| Mode | How | Used for |
|------|-----|----------|
| Dev | `npm run build && npm run dev` (backend on :8001), then `cd frontend && npm run dev`, then open http://localhost:5173 | B, C, E, F, H |
| Docker | see "Running Docker locally" below, then open http://localhost:8001 (uses `.env`) | A, D, G: the same image Cloud Run runs |
| CI | the `docker-smoke` check on every PR builds the image and boots it (`/health`, Node v22) | every PR, and a backstop for A, D, G |
| CLI | `cd packages/server; npm run cli -- --symbols AAPL NVDA --format markdown` | B, E, H, and the step 11 comparison |

**Running Docker locally.** The frontend's Supabase settings are baked in at build time and must be passed as build args, as `deploy.yml` does. In PowerShell, from the repo root:

```powershell
Get-Content frontend/.env | ForEach-Object { if ($_ -match '^(VITE_[A-Z_]+)=(.*)$') { Set-Item "env:$($matches[1])" $matches[2].Trim('"') } }
docker compose build --build-arg VITE_SUPABASE_URL=$env:VITE_SUPABASE_URL --build-arg VITE_SUPABASE_PUBLISHABLE_KEY=$env:VITE_SUPABASE_PUBLISHABLE_KEY
docker compose up
```

A plain `docker compose up --build` builds the frontend without them and shows a blank page.

**Data:** the local `.env` points at a hosted Supabase Postgres. If that is the same database production uses,
test analyses get saved into real history. Analyses and history are stored per user, so sign in with a
**separate test account** while testing.

### Checkpoint test lists

- **A: Node 22.** Build and run the Docker image locally. Sign in, open the watchlist, news, history and chat pages, and run one analysis. Everything behaves as before. `docker compose exec app node -v` prints `v22.x`, and the `docker-smoke` check is green on the PR.
- **B: Analysis on the engine.**
  - Run one analysis from the web app and one from the CLI (`cd packages/server; npm run cli -- --symbols AAPL NVDA --format markdown`).
  - Check the report looks the same as before.
  - Check that History shows the new snapshot with price, P/E, market cap, etc. filled in.
  - Temporarily set an invalid `GEMINI_API_KEY` and confirm you get the friendly "rejected the API key" message.
- **C: Chat on the engine.**
  - Ask a question that needs a tool (e.g. "what's the latest news on NVDA?").
  - Check that the tool indicator appears, the answer streams in smoothly, and the past-analysis context is used.
  - Confirm the friendly error still shows with a bad key.
- **D: End of Phase 1.** Full pass: watchlist add/remove, analysis (web + CLI), history, chat, news, quick facts, search, then a Docker build, and the `docker-smoke` check is green on the PR. This is a good point to merge to `main` and deploy.
- **E: Analysis with in-process tools.**
  - Same checks as B.
  - The analysis should start faster.
  - Confirm no `news-server` / `fundamentals-server` / `history-server` child processes appear while it runs.
- **F: Chat with in-process tools.**
  - Same checks as C.
  - Chat replies should start faster.
  - Sign in as two different users and confirm each chat only sees that user's own analysis history.
- **G: End of Phase 2.** Same full pass as D. Also run one MCP server by hand (`node packages/server/dist/servers/news-server.js`) to confirm it still starts, and the `docker-smoke` check is green on the PR. This is a good point to merge and deploy.
- **H: Code mode added.**
  - With `ANALYSIS_CODE_MODE` unset, analysis behaves exactly as at checkpoint E.
  - Set it to `true` and run one analysis. Check the report and snapshot look right.
- **I: Code mode results.** Review the comparison table together and decide in step 12.

### Step 0: Node 22 runtime
- `Dockerfile`: change both stages from `node:20-alpine` to `node:22-alpine`.
- Add `"engines": { "node": ">=22" }` to the root `package.json`.
- Verify: `docker build`, then run the container locally and load the app.

### Step 1: Error classifier understands AI SDK errors
- `lib/errors.ts`: `classifyProviderError` reads `status ?? statusCode` and unwraps `RetryError.lastError` / `error.cause`.
- Add tests in `errors.test.ts` using AI SDK-shaped errors (`APICallError` with `statusCode` 402/429/401/500).
- No behaviour change on its own. It only makes step 3 safe.

### Step 2: Add the engine (not wired up yet)
- Add the dependencies `ai`, `@ai-sdk/anthropic`, `@ai-sdk/google-vertex`, `@ai-sdk/openai-compatible`, `@ai-sdk/openai`.
- Create `llm/provider.ts`, `llm/tools.ts`, `llm/engine.ts` as designed above.
- Unit tests with `MockLanguageModelV4`:
  - Provider selection.
  - The tool loop runs tools in order and feeds results back.
  - A tool error returns `"Error: ..."` to the model.
  - Hitting the step limit throws `ToolLoopError`.
  - The timeout throws `AnalysisTimeoutError`.
  - `stream()` fires `onToken`, `onToolStart` and `onToolDone` in order.
  - A provider error is mapped by `classifyProviderError`.
- Nothing calls the engine yet, so the app behaves exactly as before.

### Step 3: Move the analysis agent onto the engine
- `StockAnalysisOrchestrator` keeps its public API (`setup`, `analyzeWatchlist`, `cleanup`, `model`), so `AnalysisService`, the CLI and the web routes don't change.
- The constructor option `client` is replaced by `languageModel?: LanguageModel`, for test injection.
- Remove `runAnthropicLoop` and `runOpenAILoop`, and `createClient`.
- `tool-schemas.ts` builds `submit_stock_analysis` as an AI SDK tool, as described above.
- Rewrite `orchestrator.test.ts` and `orchestrator-structured.test.ts` against `MockLanguageModelV4`. Keep every existing test case's intent.
- Verify by hand: `cd packages/server; npm run cli -- --symbols AAPL NVDA --format markdown` on `gemini-2.5-flash`, then compare the report shape and stored snapshot fields with a run from `main`.

### Step 4: Move the chat agent onto the engine
- `routes/chat.ts` uses `engine.stream()`. Remove `runAnthropicStreamingLoop`, `runOpenAIStreamingLoop` and the local client factories.
- The SSE event contract (`token`, `tool_start`, `tool_done`, `context_retrieved`, `done`, `error`) is unchanged.
- Rewrite `chat.test.ts` against `MockLanguageModelV4`. Keep the "stream always terminates" cases.
- Verify by hand: chat in the browser on Gemini, including a question that triggers a tool call.

### Step 5: Clean up
- Remove the unused dependencies `@anthropic-ai/sdk`, `openai` and `@anthropic-ai/vertex-sdk`.
- Keep `zod-to-json-schema` (still used for `submit_stock_analysis`).
- Update `CLAUDE.md` (the "Dual-provider LLM support" section and the data flow) to describe `llm/`.

### Step 6: Move the tool code out of the MCP servers (no behaviour change)
- Create `tools/types.ts`, `tools/news.ts`, `tools/fundamentals.ts`, `tools/history.ts` and `tools/index.ts`. Move each tool's input schema, description and logic into them, unchanged.
- Give each tool an `outputSchema` (Zod) describing what it already returns, and have `execute` return the object instead of a JSON string. Most shapes already exist in `@stockwatch/shared` (`NewsArticleSchema`, `StockFundamentalsSchema`, …), so reuse them.
- `servers/*.ts` register those same `AppTool`s with `McpServer` (`inputSchema: tool.inputSchema.shape`).
- Add unit tests for each tool's `execute`, with `fetch`, yahoo-finance2 and vector-store mocked. Each test also checks that the output parses against the tool's `outputSchema`, and that the MCP wrapper's text equals today's output.
- The app still talks to the servers over MCP, so nothing changes at runtime.

### Step 7: Run the analysis agent on in-process tools
- `llm/tools.ts` gains `appToolsToAiSdk(...)`, with the timeout, retry and error-string behaviour described above.
- `StockAnalysisOrchestrator.setup` stops starting the MCP servers and uses `appToolsToAiSdk(allTools, { userId, exclude: ['store_analysis'] })`.
- Verify by hand: CLI analysis run, then compare the report and the stored snapshot with the step 5 output.

### Step 8: Run the chat agent on in-process tools
- `routes/chat.ts` stops calling `createUserMCPManager` and uses `appToolsToAiSdk(allTools, { userId })`.
- Verify by hand: chat in the browser, including a tool call, and check that each message starts faster.

### Step 9: Remove the MCP client code
- Delete `agent/mcp-client.ts`, `agent/mcp-singleton.ts`, `tests/mcp-client.test.ts`, and the MCP adapter in `llm/tools.ts`.
- Keep `@modelcontextprotocol/sdk`, because the servers still use it.
- Update `CLAUDE.md`: the tools live in `tools/`, the MCP servers are optional thin wrappers, and the app no longer spawns child processes.

## Phase 3: Code mode for the analysis agent (optional trial)

**What it is.** [`@ai-sdk/code-mode`](https://ai-sdk.dev/docs/ai-sdk-core/code-mode), the AI SDK's official
code mode package (v2.0.0, peer `ai@7.1.0`). It adds one `code_mode` tool. Instead of calling tools one model
round trip at a time, the model writes a short JavaScript or TypeScript script that calls the tools. The
script runs in an isolated QuickJS sandbox with a timeout, and only its final JSON result goes back to the model.
`experimental_toolCallers` controls which tools a script may call and which may still be called directly.

**Why the analysis agent.** It calls about six data tools per stock (news, fundamentals, price history,
analyst recommendations, history search, sentiment trend). Each call is a separate model round trip, all
capped at 30 steps. A 5-stock watchlist uses around 30 round trips and can hit that cap. With code mode the
model can fetch everything for every stock in one script, which means:
- fewer round trips, so runs should be faster and cheaper
- much less risk of hitting the step limit
- less raw tool output filling up the model's context

**Scope:**
- **Analysis agent only.** Chat stays on direct tool calls: calls made inside a script don't map onto chat's per-tool `tool_start` / `tool_done` events, so chat's progress display would get coarser.
- **`submit_stock_analysis` stays a direct tool call.** Its capture logic is unchanged.
- **`store_analysis` stays hidden from analysis**, as before.
- **Behind a setting:** `ANALYSIS_CODE_MODE=true`, default **off**. The Phase 2 behaviour stays the default until the trial shows code mode is better.

**Prerequisite:** Phase 2 is complete. The tools are in-process AI SDK tools with `outputSchema`.

### Step 10: Add code mode behind a setting
- Add the dependency `@ai-sdk/code-mode`, pinned exactly, and pin `ai` to the matching exact version.
- In the analysis path, when `ANALYSIS_CODE_MODE=true`:
  - add `experimental_codeModeTool({ executionPolicy: { timeoutMs: 30_000 } })` as `code_mode`
  - set `experimental_toolCallers` so the six data tools may be called from `code_mode` (and directly), and `submit_stock_analysis` only directly
- Logging: log each `code_mode` run (duration, error) plus each tool it calls, using the same `tool_call` / `tool_done` / `tool_error` events.
- Prompt: add a short code mode section to `SYSTEM_PROMPT` **only when the setting is on**. It should tell the model to fetch all data for all symbols in one script, then call `submit_stock_analysis` per stock, then write the report.
- Tests with `MockLanguageModelV4`:
  - With the setting off, the tool set is identical to Phase 2.
  - With it on, a scripted `code_mode` call runs the data tools and returns their combined result.
  - A script error or timeout reaches the model as a tool error and doesn't end the run.

### Step 11: Compare code mode against Phase 2
- Run the same watchlist (for example 5 symbols) with the setting off and on, several times each, on `gemini-2.5-flash`.
- Record, in a table in this README:
  - total duration
  - input and output tokens
  - number of model steps
  - failures
  - whether every stock produced a valid `submit_stock_analysis` payload
  - whether `parse-snapshot.ts` extracted the same fields
- Also run once with a `claude-*` model, if one is available.

### Step 12: Decide
- **Clearly better** (faster or cheaper with no loss in report or snapshot quality): turn it on by default and keep the setting as a kill switch.
- **Not clearly better:** remove the dependency, the setting and the prompt section. Phase 2 stays as it is, because Phase 3 changes nothing else.

**Phase 3 risks**

| Risk | Mitigation |
|------|------------|
| Experimental API (`experimental_codeModeTool`, `experimental_toolCallers`) changes | Pinned exact versions. Code confined to the analysis path in `llm/`. Off by default. |
| `ai` and `@ai-sdk/code-mode` must be upgraded together (exact peer version) | Upgrade them in the same PR. Note it in `CLAUDE.md`. |
| The model writes poor or failing scripts | Script errors go back to the model as tool errors, and the model can fall back to direct calls (which stay allowed). Step 11 measures failures. |
| Large combined results bloat the context | The prompt asks the script to return only the fields the report needs. Step 11 measures tokens. |

### Later (separate effort)
- Embeddings onto the engine (`embed()` / `embedMany()`), with a small adapter so the LangChain `PGVectorStore` retriever can use them.
- **Existing bug, fix with the embeddings work:** chat's history search (`searchHistoryBroadQuery`) always fails with `relation "analysisembedding" does not exist`, so chat never gets past-analysis context ("context retrieved" is 0). LangChain's `PGVectorStore` doesn't quote `tableName`, so Postgres lowercases it. Likely fix: add `schemaName: 'public'` in `getVectorStore()`, then check that the `userId` metadata filter matches the stored rows. The same happens on `main`. Found at checkpoint C.
- Consider switching Gemini to the native `@ai-sdk/google` provider once there's a way to compare report output.

## Risks

| Risk | Mitigation |
|------|------------|
| Gemini output changes and breaks `parse-snapshot.ts` | Same endpoint and same prompts. Structured payload stays the primary source. Manual comparison in step 3. |
| AI SDK v7 API churn | Pin exact versions. All AI SDK usage is confined to `llm/`. |
| Vertex permissions for chat | Called out above. Only matters when `MODEL=claude-*`. |
| Test rewrite hides a regression | Port each existing test case one-for-one before adding new ones. |
| In-process tools share the main server's memory and event loop (a slow yahoo-finance call no longer runs in its own process) | Per-tool 30s timeout kept. All tool I/O is already async. |
| `history` tools forget the user scope once `ANALYSIS_USER_ID` is gone | `userId` is a required field of `ctx`. Tests assert that `searchHistory` / `storeAnalysis` receive it. |

## Left to the implementer
- Exact file and function names inside `llm/`.
- Whether `engine` is a module of functions or a small class.
- How the timeout `AbortSignal` is combined with a client-disconnect signal in chat. Recommended: abort the run when the SSE connection closes.
