# Step 8: Chat on In-Process Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the chat route stops starting 3 MCP servers for every message and uses the in-process tools (`allTools`) instead.

**Architecture:**
- `routes/chat.ts` drops `createUserMCPManager` and `mcpManager.cleanup()`.
- Tools come from `appToolsToAiSdk(allTools, { userId, timeoutMs: 30_000 })`. Chat keeps all 8 tools, `store_analysis` included.
- The SSE events, the history-search context and the error handling are unchanged.

**Spec:** `docs/llm-engine-migration/README.md` (Step 8, Checkpoint F)

## Global Constraints

- **SSE output is identical:** `token`, `tool_start`, `tool_done`, `context_retrieved`, `done`, `error`. The stream always ends with `done` or `error`.
- **`userId` is the request's `req.userId`,** passed to the tools as `ctx.userId`, so each user's history tools only see that user's data.
- **No exclusions:** chat still has `store_analysis`.
- **Same time limit as today's chat:** 30 s per tool, retry included.
- **A tool that throws** still sends `tool_done`, the model receives the message, and the stream ends with `done`.
- **`mcp-singleton.ts` stays** until step 9, unused.
- **No production files change.**

## Review Focus

1. **userId isolation between two users,** the README's checkpoint F concern. Covered by a test that sends two requests with different `req.userId` and checks the `ctx.userId` each tool call received.
2. **No MCP manager is created per message.** Covered by a test asserting `createUserMCPManager` is never called.

### Task 1: Chat uses `allTools`

**Files:**
- Modify: `packages/server/src/web/routes/chat.ts`
- Modify: `packages/server/tests/chat.test.ts`
  - Mock `../src/tools/index.js` so `allTools` is a list of fake `AppTool`s.
  - `createApp` sets `req.userId` from an `x-test-user` header.
  - Port every MCP-based case to the fake tools.

- [ ] **Write failing tests,** porting all the existing cases plus:
  - `does not start MCP servers` (the `createUserMCPManager` mock is never called)
  - `passes each request's userId to the tools` (two users, two different `ctx.userId`s)
  - `chat can use store_analysis` (the model's tool list includes it)
  - The old `sends error event when the MCP manager rejects` becomes `sends error event when the watchlist lookup rejects`: same guarantee, different failure source.
- [ ] **Run them and see them fail,** then implement, then run them and see them pass. Then `npm run build && npm test`.
- [ ] **Commit:** `feat: chat runs tools in-process`

## 🛑 Checkpoint F (stop and hand over)

The README list:
- the same checks as C
- chat replies start faster
- sign in as two different users and confirm each chat only sees that user's own analysis history

That last check is limited by the known history-search bug. The `search_history` tool path still works, so ask about a stock that one user analysed and the other didn't.
