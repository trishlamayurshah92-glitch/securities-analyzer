# Step 9: Remove the MCP Client Code Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** delete the MCP client side, which nothing uses since steps 7–8, and the startup warm-up that still spawns 3 idle MCP server processes. Then update `CLAUDE.md`. This ends Phase 2.

**Spec:** `docs/llm-engine-migration/README.md` (Step 9, Checkpoint G)

## Global Constraints

- **The MCP servers stay** (`src/servers/*.ts`, `tools/mcp.ts`) for outside MCP clients. They must still build, start, and advertise the same tools as the step 6 baseline.
- **`@modelcontextprotocol/sdk` stays in `package.json`,** because the servers use it. No package manifest changes.
- **No behaviour change for users.** The only runtime difference is that the server no longer spawns 3 MCP processes at boot.
- **No Dockerfile or workflow changes.**

## Review Focus

1. **Nothing in the app imports the MCP client.** A guard test scans `src/` and fails if any file outside `servers/` and `tools/mcp.ts` imports from `@modelcontextprotocol/sdk`.
2. **The servers still work.** `listTools` against the rebuilt `dist/servers` must match the baseline.

### Task 1: Delete the client and update the docs

**Files:**
- Delete: `src/agent/mcp-client.ts`, `src/agent/mcp-singleton.ts`, `tests/mcp-client.test.ts`, `tests/llm-tools.test.ts` (it only covers `mcpToolsToAiSdk`; the in-process adapter is covered by `llm-app-tools.test.ts`)
- Modify: `src/llm/tools.ts` (remove `mcpToolsToAiSdk` and `McpToolOptions`), `src/llm/index.ts`, `src/web/app.ts` (remove the warm-up)
- Modify tests that mock the deleted modules: `tests/chat.test.ts`, `tests/orchestrator.test.ts`, `tests/web-api.test.ts`. Their "does not start MCP servers" assertions are replaced by the guard test.
- Create: `tests/no-mcp-client.test.ts` (the guard)
- Modify: `CLAUDE.md`:
  - the data flow
  - the "Important" build note
  - the MCP servers section
  - the monorepo structure line
  - the key files

- [ ] **Write the guard test and see it fail.** `mcp-client.ts` and `mcp-singleton.ts` import the SDK client.
- [ ] **Delete and edit,** then run the guard test and see it pass. Then `npm run build && npm test`.
- [ ] **Verify** that `listTools` against the rebuilt `dist/servers` deep-equals the baseline, and that `git grep` for `MCPClientManager|getMCPManager|createUserMCPManager|mcpToolsToAiSdk` in `packages/` finds nothing.
- [ ] **Commit:** `refactor: remove the MCP client (tools run in-process)` and `docs: CLAUDE.md for in-process tools`

## 🛑 Checkpoint G (end of Phase 2, stop and hand over)

The README list:
- the same full pass as D
- run one MCP server by hand to confirm it still starts
- the `docker-smoke` check is green on the PR

Then ask whether to push and open the Phase 2 PR.
