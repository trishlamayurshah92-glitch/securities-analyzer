# Steps 1–3: Analysis Agent on the Shared Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the analysis agent off its two hand-written loops onto one AI SDK–based engine (`packages/server/src/llm/`), with identical behaviour for the user.

**Architecture:**
- `llm/provider.ts` turns `MODEL` into an AI SDK `LanguageModel`.
- `llm/tools.ts` wraps the existing `MCPClientManager` tools as AI SDK tools.
- `llm/engine.ts` runs the tool loop with `generateText` and today's limits.
- `StockAnalysisOrchestrator` keeps its public API and delegates to the engine.
- Chat is untouched; it moves in step 4.

**Tech Stack:** `ai@7.1.0`, `@ai-sdk/anthropic@4.0.114`, `@ai-sdk/google-vertex@5.0.154`, `@ai-sdk/openai-compatible@3.0.99`, `@ai-sdk/openai@4.0.129`, Vitest with `MockLanguageModelV4` from `ai/test`, zod 3.25.

**Spec:** `docs/llm-engine-migration/README.md` (sections "Design", "Parity settings", "`submit_stock_analysis`", Steps 1–3, Checkpoint B)

## Global Constraints

- **Production files:** only `packages/server/package.json` and `package-lock.json` change, to add the dependencies named here. No Dockerfile, compose or workflow changes.
- **Pinned versions:** exact versions as listed in Tech Stack (`--save-exact`).
- **Parity values** (copied from the spec):
  - `maxRetries: 0`
  - `toolCallConcurrency: 1`
  - step limit 30, enforced with `stopWhen: isStepCount(30)`. Hitting it throws `ToolLoopError('Exceeded maximum tool iterations (30)')`
  - overall timeout 600 000 ms, enforced with `AbortSignal.timeout`. Hitting it throws `AnalysisTimeoutError('Analysis timed out after 600000ms')`
  - per-tool timeout 30 000 ms, through `callToolWithTimeout`
- **`maxOutputTokens: 8192` only for `claude-*` models.** The OpenAI and Gemini paths send no max today; adding one could truncate multi-stock reports.
- **Tools hidden from the analysis agent:** `store_analysis` and `submit_stock_analysis` from the MCP list. `submit_stock_analysis` is then added locally.
- **Tool error text returned to the model:** `` `Error: ${String(e)}` `` (the wrapper catches it, exactly as the OpenAI path does today).
- **Log event names and fields:**
  - `tool_call` with `{ tool, iteration }`
  - `tool_done` with `{ tool, duration_ms, iteration }`
  - `tool_error` with `{ tool, error, duration_ms }`
  - `llm_provider_error` with `{ model, code, upstream_status, error }`
  - `structured_analysis_captured` with `{ symbol }`
  - `structured_analysis_invalid` with `{ symbol, issues }`
- **Gemini endpoint:**
  - `createOpenAICompatible({ name: 'gemini', baseURL: OPENAI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai/', apiKey: GEMINI_API_KEY }).chatModel(model)`
  - A missing key throws `ConfigError('GEMINI_API_KEY environment variable is required for Gemini models.')`
- **Other non-Claude models:** `createOpenAI({ baseURL: OPENAI_BASE_URL }).chat(model)`. Use `.chat()`, not the default call: the default uses the Responses API, and today's code uses Chat Completions.
- **User message:** byte-identical to today's `runAnthropicLoop` / `runOpenAILoop` text.
- **Unchanged files:** `AnalysisService`, the CLI, the web routes, `prompts.ts`, `chat.ts`, and the MCP servers.

## Review Focus

1. **Provider failure after some tools have run.** A 402 on the second model call, after a tool call, must still surface as `LLM_QUOTA_EXCEEDED`, not a generic error. Test in Task 4.
2. **Empty final text.** When the model's last step has no text, the report is `''`, matching today's `message.content ?? ''`. Test in Task 6.
3. **The model calls an unknown tool, or sends malformed JSON input.** The run continues and the model sees an error result. (The AI SDK does this by itself; checked in a spike.) Test in Task 4.
4. **The same symbol is submitted twice.** The last payload wins, as with today's `Map.set`. Test in Task 6.
5. **Analysis called without `setup()`.** The existing tests call `analyzeWatchlist` directly with an injected model. The orchestrator must resolve its `LanguageModel` lazily and must not require `setup()`. Covered by the Task 6 tests, which inject a model and never call `setup()`.

---

### Task 1: Error classifier understands AI SDK errors (README step 1)

**Files:**
- Modify: `packages/server/src/lib/errors.ts` (`classifyProviderError`)
- Test: `packages/server/tests/errors.test.ts` (new `describe('classifyProviderError with AI SDK errors')`)

**Interfaces:**
- Produces: `classifyProviderError(e: unknown): LLMProviderError | null`. The signature is unchanged; it now also understands `statusCode`, `lastError` and `cause`.

- [ ] **Step 1: Write failing tests**

Use plain objects shaped like AI SDK errors (the `ai` package isn't installed until Task 2):

```ts
const apiErr = (statusCode: number, message = 'x') => ({ name: 'AI_APICallError', statusCode, message });

it('402 statusCode → LLM_QUOTA_EXCEEDED', () => {
  expect(classifyProviderError(apiErr(402))?.code).toBe('LLM_QUOTA_EXCEEDED');
});
it('429 statusCode with quota message → LLM_QUOTA_EXCEEDED', () => {
  expect(classifyProviderError(apiErr(429, 'RESOURCE_EXHAUSTED: quota'))?.code).toBe('LLM_QUOTA_EXCEEDED');
});
it('429 statusCode → LLM_RATE_LIMITED', () => {
  expect(classifyProviderError(apiErr(429))?.code).toBe('LLM_RATE_LIMITED');
});
it('401 statusCode → LLM_AUTH', () => {
  expect(classifyProviderError(apiErr(401))?.code).toBe('LLM_AUTH');
});
it('503 statusCode → LLM_UNAVAILABLE, upstreamStatus kept', () => {
  const r = classifyProviderError(apiErr(503));
  expect(r?.code).toBe('LLM_UNAVAILABLE');
  expect(r?.upstreamStatus).toBe(503);
});
it('RetryError wrapping a 429 → LLM_RATE_LIMITED', () => {
  expect(classifyProviderError({ name: 'AI_RetryError', message: 'Failed after 3 attempts', lastError: apiErr(429) })?.code).toBe('LLM_RATE_LIMITED');
});
it('error whose cause is a 402 → LLM_QUOTA_EXCEEDED', () => {
  expect(classifyProviderError({ message: 'wrapped', cause: apiErr(402) })?.code).toBe('LLM_QUOTA_EXCEEDED');
});
it('timeout DOMException is not a provider error', () => {
  expect(classifyProviderError(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toBeNull();
});
```

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/errors.test.ts`
Expected: the `statusCode`, RetryError and cause cases FAIL (they return `null`). The DOMException case passes already, which is fine: it guards against a regression.

- [ ] **Step 3: Implement in `classifyProviderError`**

- Read `status ?? statusCode`.
- If the input has a `lastError` (RetryError) and the top level isn't classified, classify `lastError`.
- Otherwise, if it has a `cause`, classify the `cause`.
- Recurse at most 3 levels deep.
- Keep the existing early `AppError → null`, and the existing messages and codes exactly as they are.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/errors.test.ts`. Expected: all pass, including the pre-existing cases.

- [ ] **Step 5: Commit**: `fix: classify AI SDK provider errors (statusCode, RetryError, cause)`

---

### Task 2: Dependencies and provider selection (README step 2, part 1)

**Files:**
- Modify: `packages/server/package.json`, `package-lock.json`
- Create: `packages/server/src/llm/provider.ts`
- Test: `packages/server/tests/llm-provider.test.ts`

**Interfaces:**
- Produces:
  - `getLanguageModel(modelName: string, env: NodeJS.ProcessEnv = process.env): LanguageModel`
  - `isAnthropicModel(modelName: string): boolean`, true when the name starts with `claude-`

- [ ] **Step 1: Install the pinned dependencies**

Run: `npm install --save-exact -w @stockwatch/server ai@7.1.0 @ai-sdk/anthropic@4.0.114 @ai-sdk/google-vertex@5.0.154 @ai-sdk/openai-compatible@3.0.99 @ai-sdk/openai@4.0.129`
Expected: exit 0. `packages/server/package.json` lists them without `^`.

- [ ] **Step 2: Write failing tests**

Pass `env` explicitly; never mutate `process.env`. Assert on `model.provider` and `model.modelId`:

| Input | Expected |
|-------|----------|
| `claude-sonnet-4-5`, `{ ANTHROPIC_API_KEY: 'k' }` | `provider === 'anthropic.messages'` |
| `claude-sonnet-4-5`, `{ GCP_PROJECT: 'p' }` | `provider === 'googleVertex.anthropic.messages'` |
| `gemini-2.5-flash`, `{ GEMINI_API_KEY: 'k' }` | `provider === 'gemini.chat'`, `modelId === 'gemini-2.5-flash'` |
| `gemini-2.5-flash`, `{}` | throws `ConfigError` with the exact message from Global Constraints |
| `gpt-4o-mini`, `{ OPENAI_API_KEY: 'k' }` | `provider === 'openai.chat'` (not `openai.responses`) |

Plus: `isAnthropicModel('claude-x')` is true, and `isAnthropicModel('gemini-2.5-flash')` is false.

- [ ] **Step 3: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/llm-provider.test.ts`. Expected: FAIL, because the module can't be found.

- [ ] **Step 4: Implement `provider.ts`** following the rules in Global Constraints and the README "Provider selection" table.
  - Vertex location: `env.GCP_REGION ?? 'us-central1'`.
  - Anthropic: `createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })`.

- [ ] **Step 5: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/llm-provider.test.ts`, then `npm run build`. Expected: all pass, and the build succeeds.

- [ ] **Step 6: Commit**: `feat(llm): add AI SDK dependencies and provider selection`

---

### Task 3: MCP tools as AI SDK tools (README step 2, part 2)

**Files:**
- Create: `packages/server/src/llm/tools.ts`
- Test: `packages/server/tests/llm-tools.test.ts`

**Interfaces:**
- Consumes: `MCPClientManager.getAllToolsForClaude(): { name; description; input_schema }[]` and `callToolWithTimeout(name, args, timeoutMs): Promise<string>`
- Produces: `mcpToolsToAiSdk(manager: Pick<MCPClientManager, 'getAllToolsForClaude' | 'callToolWithTimeout'>, opts: { exclude?: string[]; timeoutMs: number; getIteration?: () => number }): ToolSet`

- [ ] **Step 1: Write failing tests** with a fake manager object (a plain object with these two methods):
  - `exposes each MCP tool except excluded ones`: the manager has `get_company_news` and `store_analysis`, and `exclude: ['store_analysis']`. Expect the result's keys to be exactly `['get_company_news']`.
  - `execute calls callToolWithTimeout with the input and timeoutMs`: call `tools.get_company_news.execute!({ symbol: 'AAPL' }, { toolCallId: 't', messages: [] } as any)`. Expect the fake to be called with `('get_company_news', { symbol: 'AAPL' }, 30000)` and the result to be the fake's string.
  - `a failing tool returns "Error: ..." instead of throwing`: the fake rejects with `new Error('boom')`. Expect execute to resolve to `'Error: Error: boom'` (that is `` `Error: ${String(e)}` ``).
  - `does not validate input`: the input schema requires `symbol`; calling execute with `{}` still reaches the fake.

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/llm-tools.test.ts`. Expected: FAIL, because the module can't be found.

- [ ] **Step 3: Implement `tools.ts`**
  - Use `tool({ description, inputSchema: jsonSchema(input_schema), execute })`. `jsonSchema` without a validator passes input through unchecked, as today.
  - Log `tool_call`, `tool_done` and `tool_error` with the fields from Global Constraints, taking `iteration` from `getIteration?.()`.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/llm-tools.test.ts`. Expected: all pass.

- [ ] **Step 5: Commit**: `feat(llm): expose MCP tools as AI SDK tools`

---

### Task 4: The engine: `runAgent` (README step 2, part 3)

**Files:**
- Create: `packages/server/src/llm/engine.ts`
- Create: `packages/server/src/llm/index.ts` (re-exports `getLanguageModel`, `isAnthropicModel`, `mcpToolsToAiSdk` and `runAgent`)
- Test: `packages/server/tests/llm-engine.test.ts`

**Interfaces:**
- Consumes: `classifyProviderError`, `ToolLoopError` and `AnalysisTimeoutError` from `lib/errors.ts`
- Produces:
  ```ts
  interface RunAgentOptions {
    model: LanguageModel; modelName: string; system: string; messages: ModelMessage[];
    tools: ToolSet; maxSteps: number; timeoutMs: number; maxOutputTokens?: number;
    onStep?: (stepNumber: number) => void;   // 1-based, called before each model call
  }
  runAgent(opts: RunAgentOptions): Promise<{ text: string; steps: number }>
  ```
  Chat's `streamAgent` is added in step 4 together with its only caller.

- [ ] **Step 1: Write failing tests** with `MockLanguageModelV4`.
  - **Mock results:**
    - `doGenerate` returns `{ content, finishReason: { unified, raw }, usage, warnings: [] }`.
    - A tool call is `{ type: 'tool-call', toolCallId, toolName, input: JSON.stringify(args) }`.
    - Text is `{ type: 'text', text }`.
  - **Test cases:**
    - `runs tools then returns final text`: step 1 calls tool `t`, and step 2 returns text `'report'`. Expect `{ text: 'report', steps: 2 }`. Also expect the second `doGenerateCalls[1].prompt` to contain a `role: 'tool'` message with `t`'s result.
    - `sends system prompt and uses maxRetries 0`: `doGenerateCalls[0].prompt[0]` deep-equals `{ role: 'system', content: 'SYS' }`. A `doGenerate` that throws `new APICallError({ message: 'x', url: 'u', requestBodyValues: {}, statusCode: 429 })` is called exactly once.
    - `runs tool calls one at a time`: one step with two tool calls, whose executes push `start:a`, `end:a`, `start:b`, `end:b` around a 20 ms delay. The order must be sequential.
    - `throws ToolLoopError when the step limit is reached`: the model always returns a tool call, with `maxSteps: 3`. Expect it to reject with `ToolLoopError` and message `'Exceeded maximum tool iterations (3)'`.
    - `throws AnalysisTimeoutError on timeout`: `doGenerate` waits on its `abortSignal`, with `timeoutMs: 50`. Expect it to reject with `AnalysisTimeoutError` and message `'Analysis timed out after 50ms'`.
    - `maps a provider error after a tool step` (Review Focus 1): step 1 is a tool call, and step 2 throws `APICallError` with status 402. Expect it to reject with `LLMProviderError` and code `LLM_QUOTA_EXCEEDED`.
    - `rethrows non-provider errors unchanged`: `doGenerate` throws `new Error('weird')`. Expect it to reject with that same error.
    - `unknown tool or malformed input does not end the run` (Review Focus 3): step 1 has a call to `nope` and a call to `t` with input `'{bad'`. Step 2 returns text. Expect it to resolve, with step 2's prompt containing two tool results whose `output.type` is `'error-text'`.
    - `calls onStep with 1-based step numbers`: two steps produce `[1, 2]`.

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/llm-engine.test.ts`. Expected: FAIL, because the module can't be found.

- [ ] **Step 3: Implement `runAgent`**

Call `generateText` with:
- `{ model, system, messages, tools, maxRetries: 0, toolCallConcurrency: 1, stopWhen: isStepCount(maxSteps), maxOutputTokens, abortSignal: AbortSignal.timeout(timeoutMs) }`
- `prepareStep: ({ stepNumber }) => { onStep?.(stepNumber + 1); return undefined; }`

Then:
- If the last step's `finishReason === 'tool-calls'` and `steps.length >= maxSteps`, throw `ToolLoopError`.
- `catch`:
  - a `DOMException` named `TimeoutError` → `AnalysisTimeoutError`
  - otherwise `classifyProviderError(e)`; when it returns non-null, log `llm_provider_error` and throw the mapped error
  - otherwise rethrow
- Return `{ text: result.text, steps: result.steps.length }`.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/llm-engine.test.ts`, then `npm test`. Expected: all pass. The full suite is still green, because nothing calls the engine yet.

- [ ] **Step 5: Commit**: `feat(llm): add runAgent tool loop with parity limits`

---

### Task 5: `submit_stock_analysis` as an AI SDK tool (README step 3, part 1)

**Files:**
- Modify: `packages/server/src/agent/tool-schemas.ts`. Replace the `SUBMIT_STOCK_ANALYSIS_TOOL` constant; its only user is `orchestrator.ts`, which Task 6 rewrites.
- Test: `packages/server/tests/submit-tool.test.ts`

**Interfaces:**
- Produces: `createSubmitStockAnalysisTool(onCapture: (symbol: string, payload: StructuredStockAnalysisV1 | null) => void): Tool`. The tool keeps today's description text.

- [ ] **Step 1: Write failing tests**
  - `valid payload → onCapture('AAPL', parsed) and returns '{"status":"ok"}'`. Use the `validPayload` fixture from `orchestrator-structured.test.ts`, with `symbol: 'aapl'`, and expect the key to be upper-cased to `'AAPL'`.
  - `invalid payload → onCapture('AAPL', null) and still returns '{"status":"ok"}'`. Use `{ symbol: 'AAPL', schemaVersion: 99 }`.
  - `inputSchema is the zod-derived JSON schema without validation`. Executing with the invalid payload above still reaches `onCapture`. This proves the AI SDK doesn't reject it first.

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/submit-tool.test.ts`. Expected: FAIL, because the export is missing.

- [ ] **Step 3: Implement**
  - Use `tool({ description, inputSchema: jsonSchema(zodToJsonSchema(StructuredStockAnalysisV1Schema, { $refStrategy: 'none', target: 'jsonSchema7' })), execute })`.
  - `execute` runs `safeParse` and logs `structured_analysis_captured` or `structured_analysis_invalid` as today, calls `onCapture`, and returns `'{"status":"ok"}'`.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/submit-tool.test.ts`. Expected: all pass. (`npm run build` will fail until Task 6, because `orchestrator.ts` still imports the old constant. That's expected; Task 6 fixes it.)

- [ ] **Step 5: Commit together with Task 6**. The build breaks between them, so the two tasks share one commit.

---

### Task 6: The orchestrator runs on the engine (README step 3, part 2)

**Files:**
- Modify: `packages/server/src/agent/orchestrator.ts`. Remove `createClient`, `convertToolsForOpenAI`, `runAnthropicLoop`, `runOpenAILoop` and the Anthropic and OpenAI imports.
- Rewrite: `packages/server/tests/orchestrator.test.ts` and `packages/server/tests/orchestrator-structured.test.ts`. Keep the `vi.mock('../src/agent/mcp-client.js')` setup and replace the SDK client mocks with `MockLanguageModelV4`.

**Interfaces:**
- Consumes: `getLanguageModel`, `isAnthropicModel`, `mcpToolsToAiSdk` and `runAgent` (Tasks 2–4), and `createSubmitStockAnalysisTool` (Task 5)
- Produces: the same public API as today:
  - `new StockAnalysisOrchestrator({ languageModel?: LanguageModel; mcpManager?: MCPClientManager; model?: string; userId?: string })`
  - `model: string`
  - `setup()`
  - `analyzeWatchlist(watchlist): Promise<{ report: string; structuredPayloads: Map<string, unknown> }>`
  - `cleanup()`
  - `client` is replaced by `languageModel`.

- [ ] **Step 1: Port every existing test case to `MockLanguageModelV4`, one for one.** These are the test names that must exist afterwards:
  - orchestrator.test.ts:
    - `defaults to gemini-2.5-flash`
    - `accepts custom model`
    - `processes tool calls and returns final text` (one test now; the separate Anthropic and OpenAI copies collapse into it)
    - `handles tool errors gracefully` (the model's next prompt contains `'Error: Error: MCP connection failed'`)
    - `returns empty string when final text is empty` (Review Focus 2)
    - `turns a 402 from the provider into LLM_QUOTA_EXCEEDED`
    - `rethrows non-provider errors unchanged`
    - `cleanup delegates to MCPClientManager`
    - `throws ToolLoopError after 30 iterations` (expect `'Exceeded maximum tool iterations'`)
    - `includes all symbols in user message` (`doGenerateCalls[0].prompt` user text contains AAPL, NVDA and TSLA)
  - New in orchestrator.test.ts:
    - `does not expose store_analysis to the model`: the MCP list includes `store_analysis`, and `doGenerateCalls[0].tools` names don't include it.
    - `sends maxOutputTokens 8192 only for claude models`: with `model: 'claude-x'`, `doGenerateCalls[0].maxOutputTokens === 8192`. With `gemini-2.5-flash`, it's `undefined`.
  - orchestrator-structured.test.ts:
    - `captures valid submit_stock_analysis in structuredPayloads`
    - `returns {"status":"ok"} to the model and does not call MCP for submit_stock_analysis`
    - `sets null entry for invalid submit_stock_analysis payload`
    - `last submission for the same symbol wins` (Review Focus 4)

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/orchestrator.test.ts packages/server/tests/orchestrator-structured.test.ts`. Expected: FAIL, because the constructor ignores `languageModel` and still calls the old SDK clients.

- [ ] **Step 3: Rewrite the orchestrator internals**
  - `setup()` connects the MCP servers exactly as today, and resolves `languageModel ??= getLanguageModel(this.model)`.
  - `analyzeWatchlist`:
    - resolves the model lazily (Review Focus 5)
    - builds the tools from `mcpToolsToAiSdk(manager, { exclude: ['store_analysis', 'submit_stock_analysis'], timeoutMs: 30_000, getIteration })` plus `submit_stock_analysis: createSubmitStockAnalysisTool(...)`
    - calls `runAgent` with `SYSTEM_PROMPT`, the unchanged user message, `maxSteps: 30`, `timeoutMs: 600_000`, and `maxOutputTokens` only when `isAnthropicModel(this.model)`
    - returns `{ report: text, structuredPayloads }`

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/orchestrator.test.ts packages/server/tests/orchestrator-structured.test.ts`, then `npm run build && npm test`.
Expected: all pass, the build succeeds, and `analysis-service.test.ts` and `cli.test.ts` are green and unmodified.

- [ ] **Step 5: Commit Tasks 5 and 6 together**: `feat: run the analysis agent on the shared LLM engine`

---

## 🛑 Checkpoint B (stop here and hand over to the user)

Report what changed, then give the user these steps (from the README):
1. **Dev mode:** `npm run build && npm run dev`, then `cd frontend && npm run dev`, then http://localhost:5173. Sign in with the test account and run an analysis on 1–2 symbols. The report looks like before. History shows the snapshot with price, P/E, market cap, etc.
2. **CLI:** `cd packages/server; npm run cli -- --symbols AAPL NVDA --format markdown`. The report renders.
3. **Error handling:** set `GEMINI_API_KEY=bad` in `.env` temporarily, restart the backend and run an analysis. The error shown matches what `main` shows for the same bad key. (Google may answer a bad key with HTTP 400 rather than 401. In that case both versions show the generic message, and that's still parity.) Then restore the key.
4. **Chat:** it's unchanged in this step, but quickly confirm it still answers.

Do not start step 4 until the user gives the go-ahead.
