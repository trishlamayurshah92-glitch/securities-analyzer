# Step 4: Chat on the Shared Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the chat route off its two hand-written streaming loops onto the shared engine. The SSE events the frontend receives stay exactly the same.

**Architecture:**
- `llm/engine.ts` gains `streamAgent`, built on `streamText`. It shares settings and error mapping with `runAgent`.
- `routes/chat.ts` keeps its request handling, RAG context and SSE writing. The only change is that it calls `streamAgent` with tools from `mcpToolsToAiSdk`.
- Tool events are emitted by wrapping each tool's `execute`, so `tool_start` and `tool_done` keep today's order: start A, done A, start B, done B.

**Tech Stack:** `ai@7.1.0` (`streamText`), `MockLanguageModelV4` + `convertArrayToReadableStream` from `ai/test`, supertest.

**Spec:** `docs/llm-engine-migration/README.md` ("Deliberate behaviour changes (chat only)", Step 4, Checkpoint C)

## Global Constraints

- **SSE contract, unchanged:** the event types are `token {content}`, `tool_start {name}`, `tool_done {name}`, `context_retrieved {count}`, `done`, `error {message}`. The stream always ends with `done` or `error`.
- **Error message to the user:** `providerError?.message ?? 'Chat failed due to an unexpected server error.'` (as today).
- **Chat limits** (new, from the spec):
  - step limit 30, enforced with `stopWhen: isStepCount(30)`. Hitting it throws `ToolLoopError`.
  - timeout 5 minutes (300 000 ms). Hitting it throws `AnalysisTimeoutError('Chat timed out after 300000ms')`.
  - Both end as the generic SSE `error` event.
- **Same parity settings as analysis:**
  - `maxRetries: 0`
  - `toolCallConcurrency: 1`
  - `maxOutputTokens: 4096` only for `claude-*` (today's chat value for Anthropic; the OpenAI path sends none)
- **Chat keeps every MCP tool,** `store_analysis` included (no `exclude`).
- **Per-tool calls now use `callToolWithTimeout`** (30 000 ms plus one network retry) instead of `callTool` with no limit. This is a deliberate change, part of "chat gets limits".
- **Model:** `getLanguageModel(process.env.MODEL ?? 'gemini-2.5-flash')`. Chat now honours `GCP_PROJECT` / Vertex (spec, deliberate change 2).
- **No production files change:** no dependency, Dockerfile or workflow edits.
- **The old SDKs stay in `package.json` until step 5,** but `chat.ts` no longer imports them.

## Review Focus

1. **Client navigates away mid-answer.** The SSE connection closes. The run is aborted, so it stops spending tokens, and the server doesn't crash writing to a closed response. Engine test in Task 1. The route wires `res.on('close')` to an `AbortController`.
2. **A provider error arrives in the middle of the stream.** `streamText` reports it as an `error` part rather than throwing. It must still become the friendly SSE `error`. Test in Task 1 (engine) and Task 2 (route, 402).
3. **Two tool calls in one step.** The events must be ordered start A, done A, start B, done B, not start A, start B, done A, done B. Test in Task 1.
4. **The model returns no text at all.** The stream still sends `done` (today's "null content" case). Test in Task 2.
5. **A tool throws.** `tool_done` is still sent, the model sees `Error: ...`, and the stream ends with `done`. Test in Task 2.

---

### Task 1: `streamAgent` in the engine

**Files:**
- Modify: `packages/server/src/llm/engine.ts`. Add `streamAgent`. Move the shared `generateText`/`streamText` settings and the error mapping into private helpers used by both functions.
- Modify: `packages/server/src/llm/index.ts` (export `streamAgent`, `StreamAgentOptions`)
- Test: `packages/server/tests/llm-engine.test.ts` (new `describe('streamAgent')`)

**Interfaces:**
- Produces:
  ```ts
  interface StreamAgentOptions {
    model: LanguageModel; modelName: string; system: string; messages: ModelMessage[];
    tools: ToolSet; maxSteps: number; timeoutMs: number; maxOutputTokens?: number;
    onToken: (text: string) => void;
    onToolStart: (toolName: string) => void;
    onToolDone: (toolName: string) => void;
    abortSignal?: AbortSignal;          // e.g. client disconnect; combined with the timeout
  }
  streamAgent(opts: StreamAgentOptions): Promise<void>
  ```
- `runAgent` keeps its signature and behaviour. All its existing tests stay green.

- [ ] **Step 1: Write failing tests.** Mocks use `doStream: [{ stream: convertArrayToReadableStream([...parts]) }, ...]`. The parts are:
  - `{type:'stream-start',warnings:[]}`
  - `{type:'text-start',id:'1'}`, `{type:'text-delta',id:'1',delta:'Hel'}`, `{type:'text-end',id:'1'}`
  - `{type:'tool-call',toolCallId,toolName,input}`
  - `{type:'finish',finishReason:{unified,raw},usage}`

  The test cases:
  - `streams text deltas to onToken in order`: deltas `'Hel'` and `'lo'` give `onToken` calls `['Hel', 'lo']`.
  - `emits tool start/done around each tool execution, one at a time` (Review Focus 3): two tool calls in one step, each tool pushing `exec:<name>`. The event log must equal `['start:a', 'exec:a', 'done:a', 'start:b', 'exec:b', 'done:b']`.
  - `sends tool results back to the model`: `doStreamCalls[1].prompt` contains the tool's result.
  - `maps a provider error into LLMProviderError` (Review Focus 2): the 2nd `doStream` throws `APICallError` with status 402. Expect it to reject with code `LLM_QUOTA_EXCEEDED`.
  - `throws ToolLoopError at the step limit`: the model always calls a tool, with `maxSteps: 2`.
  - `throws AnalysisTimeoutError on timeout`: `doStream` waits on its abort signal, with `timeoutMs: 50`. Expect it to reject with `'Chat timed out after 50ms'`.
  - `stops when the caller's abortSignal fires` (Review Focus 1): pass an `AbortController` signal and abort it after 20 ms. Expect it to reject (any error), and the model not to be called again afterwards.
  - `logs llm_run_start and llm_run_done with engine ai-sdk`

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/llm-engine.test.ts`. Expected: the new cases FAIL (`streamAgent` is not exported), and the existing `runAgent` cases pass.

- [ ] **Step 3: Implement `streamAgent`**
  - Wrap each tool in `opts.tools` that has an `execute`: call `onToolStart(name)`, then `await execute(...)`, then `onToolDone(name)` in a `finally`.
  - Call `streamText` with the shared settings and `abortSignal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.abortSignal ? [opts.abortSignal] : [])])`. Pass `onError: () => {}`, because errors are handled from the stream parts.
  - Loop over `fullStream`:
    - `'text-delta'` → `onToken(part.text)`
    - `'error'` → throw `part.error`
  - After the loop, apply the same step-limit check as `runAgent`, using `await result.finishReason` and `await result.steps`.
  - Errors go through the same mapping as `runAgent`. A timeout becomes `AnalysisTimeoutError('Chat timed out after <ms>ms')`.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/llm-engine.test.ts`. Expected: all pass, the old ones included.

- [ ] **Step 5: Commit**: `feat(llm): add streamAgent for streaming chat`

---

### Task 2: The chat route uses `streamAgent`

**Files:**
- Modify: `packages/server/src/web/routes/chat.ts`. Remove `createAnthropicClient`, `createOpenAIClient`, `runAnthropicStreamingLoop`, `runOpenAIStreamingLoop` and the `@anthropic-ai/sdk` / `openai` imports.
- Rewrite: `packages/server/tests/chat.test.ts`. Keep the mocks of `config`, `chat-prompts`, `mcp-singleton` and `db`, and keep the `parseSSE` / `createApp` helpers. Replace the SDK mocks with `vi.mock('../src/llm/provider.js', ...)`, so `getLanguageModel` returns a per-test `MockLanguageModelV4` while `isAnthropicModel` stays real.

**Interfaces:**
- Consumes: `streamAgent` and `StreamAgentOptions` (Task 1); `getLanguageModel`, `isAnthropicModel` and `mcpToolsToAiSdk` (steps 1–3)
- Produces: the same `chatRouter`. The request body (`{ message, history }`) and the SSE output are unchanged.

- [ ] **Step 1: Port every existing test case, one for one.** These test names must exist afterwards. The two provider-specific groups collapse into one:
  - input validation:
    - `returns 400 when message field is absent`
    - `returns 400 when message is not a string`
    - `returns 400 when message is an empty string`
  - SSE setup:
    - `sets Content-Type: text/event-stream`
    - `sets Cache-Control: no-cache`
  - streaming:
    - `streams token events then sends done` (two deltas produce two `token` events, in order)
    - `done is always the very last SSE event`
    - `sends done when the model returns no text` (Review Focus 4)
    - `includes system prompt and user message in the LLM call` (`doStreamCalls[0].prompt` has the system prompt from the mocked `buildChatSystemPrompt` and the user message)
    - `prepends conversation history to the message list`
  - tools:
    - `emits tool_start and tool_done, calls the tool, ends with done`
    - `passes tool result back to LLM in the second call`
    - `stream still terminates when the tool throws` (Review Focus 5: `tool_done` is sent, the model sees `Error: `, and the last event is `done`)
  - error handling:
    - `sends error event when LLM API throws — stream does not hang`
    - `sends a friendly message (not the raw error) when the provider is out of credits` (402)
    - `sends error event when the MCP manager rejects — stream does not hang`
    - `stream always ends with done or error`
    - `error event includes a human-readable message`
  - New:
    - `uses MODEL to pick the model, defaulting to gemini-2.5-flash`: `getLanguageModel` is called with `'gemini-2.5-flash'`, and with `process.env.MODEL` when it's set.
    - `chat can use store_analysis`: the MCP stub lists it, and `doStreamCalls[0].tools` names include it.
    - `sends maxOutputTokens 4096 only for claude models`
    - `sends context_retrieved before tokens`
  - The MCP stub now provides `callToolWithTimeout` (it delegates to `mockCallTool`), plus `getAllToolsForClaude` and `cleanup`.

- [ ] **Step 2: Run them and verify they fail**

Run: `npx vitest run packages/server/tests/chat.test.ts`. Expected: the streaming, tool and error cases FAIL, because the route still uses the old SDKs. The validation and SSE setup cases pass.

- [ ] **Step 3: Rewrite the LLM part of the route**
  - Everything up to and including `buildChatSystemPrompt` stays as it is.
  - Then:
    - `const model = process.env.MODEL ?? 'gemini-2.5-flash'`
    - `const abort = new AbortController(); res.on('close', () => abort.abort())`
    - `await streamAgent({ model: getLanguageModel(model), modelName: model, system: systemPrompt, messages: [...history, { role: 'user', content: message }], tools: mcpToolsToAiSdk(mcpManager, { timeoutMs: 30_000 }), maxSteps: 30, timeoutMs: 300_000, maxOutputTokens: isAnthropicModel(model) ? 4096 : undefined, onToken: (t) => sendEvent(res, { type: 'token', content: t }), onToolStart: (name) => sendEvent(res, { type: 'tool_start', name }), onToolDone: (name) => sendEvent(res, { type: 'tool_done', name }), abortSignal: abort.signal })`
  - The `catch` / `finally` blocks stay as they are.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `npx vitest run packages/server/tests/chat.test.ts`, then `npm run build && npm test`. Expected: all pass, and `git grep -n "@anthropic-ai/sdk\|from 'openai'" packages/server/src` prints nothing.

- [ ] **Step 5: Commit**: `feat: run chat on the shared LLM engine`

---

## 🛑 Checkpoint C (stop here and hand over to the user)

Report what changed, then give the user these steps (from the README):
1. **Start dev mode:** `npm run build; npm run dev`, then `cd frontend; npm run dev`, then http://localhost:5173. Sign in with the test account.
2. **Ask a question that needs a tool**, e.g. "What's the latest news on NVDA?". The tool indicator appears, and the answer streams in word by word. On Gemini this is now real streaming, so it's smoother than the old 20-character chunks. The backend logs `llm_run_start` and `llm_run_done` with `"engine":"ai-sdk"`.
3. **Ask about a stock you analysed before.** The answer uses that history (the "context retrieved" indicator shows).
4. **Errors:** with `GEMINI_API_KEY=bad`, chat shows an error message instead of hanging. Restore the key afterwards.
5. **Analysis** still works (a quick re-run).

Do not start step 5 until the user gives the go-ahead.
