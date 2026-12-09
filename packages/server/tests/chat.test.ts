import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { APICallError } from 'ai';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Module mocks — must be declared before the dynamic import of the route
// ---------------------------------------------------------------------------

vi.mock('../src/config.js', () => ({
  // Point to a path that does not exist so the route treats the watchlist as empty
  WATCHLIST_PATH: '/nonexistent/watchlist.json',
}));

vi.mock('../src/agent/chat-prompts.js', () => ({
  buildChatSystemPrompt: vi.fn(() => 'You are a stock assistant.'),
}));

// Chat must not start MCP servers any more; this mock lets a test prove it.
const mockCreateUserMCPManager = vi.fn();
vi.mock('../src/agent/mcp-singleton.js', () => ({
  createUserMCPManager: (...args: unknown[]) => mockCreateUserMCPManager(...args),
  getMCPManager: (...args: unknown[]) => mockCreateUserMCPManager(...args),
}));

// The in-process tools chat gets. Tests swap the array's contents.
const fakeTools = vi.hoisted(() => [] as unknown[]);
vi.mock('../src/tools/index.js', () => ({ allTools: fakeTools }));

const mockFindMany = vi.fn();
vi.mock('../src/lib/db.js', () => ({
  prisma: {
    watchlistItem: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
  },
}));

const mockSearchHistory = vi.fn();
vi.mock('../src/lib/vector-store.js', () => ({
  searchHistoryBroadQuery: (...args: unknown[]) => mockSearchHistory(...args),
}));

// The language model is a per-test MockLanguageModelV4; isAnthropicModel stays real.
let currentModel: MockLanguageModelV4;
const mockGetLanguageModel = vi.fn((_name: string) => currentModel);
vi.mock('../src/llm/provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/llm/provider.js')>()),
  getLanguageModel: (name: string) => mockGetLanguageModel(name),
}));

// ---------------------------------------------------------------------------
// Import route after mocks are registered
// ---------------------------------------------------------------------------

const { chatRouter } = await import('../src/web/routes/chat.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createApp() {
  const app = express();
  app.use(express.json());
  // Stands in for requireAuth: the signed-in user comes from a test header.
  app.use((req, _res, next) => {
    (req as unknown as { userId: string }).userId = req.header('x-test-user') ?? 'user-1';
    next();
  });
  app.use('/api/chat', chatRouter);
  return app;
}

/** Parse all `data:` lines from a raw SSE body into typed event objects. */
function parseSSE(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n\n')
    .flatMap((block) => block.split('\n').filter((l) => l.startsWith('data: ')))
    .map((line) => { try { return JSON.parse(line.slice(6)); } catch { return null; } })
    .filter(Boolean) as Array<Record<string, unknown>>;
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
type Part = Record<string, unknown>;
const finish = (unified: 'stop' | 'tool-calls'): Part => ({ type: 'finish', finishReason: { unified, raw: unified }, usage });
const streamOf = (...parts: Part[]) => ({
  stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as never[]),
});
/** A model step that streams the given text deltas and stops. */
const textStep = (...deltas: string[]) =>
  streamOf(
    ...(deltas.length
      ? [{ type: 'text-start', id: '1' }, ...deltas.map((delta) => ({ type: 'text-delta', id: '1', delta })), { type: 'text-end', id: '1' }]
      : []),
    finish('stop'),
  );
/** A model step that calls one tool. */
const toolStep = (toolName: string, input: object) =>
  streamOf({ type: 'tool-call', toolCallId: 'call-1', toolName, input: JSON.stringify(input) }, finish('tool-calls'));

const fundamentalsExecute = vi.fn();
const fundamentalsTool = {
  name: 'get_stock_fundamentals',
  description: 'Get fundamentals',
  inputSchema: z.object({ symbol: z.string() }),
  outputSchema: z.object({ price: z.number() }),
  execute: fundamentalsExecute,
};
const storeTool = {
  name: 'store_analysis',
  description: 'Store',
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  execute: vi.fn(async () => ({})),
};
const useTools = (...tools: unknown[]) => fakeTools.splice(0, fakeTools.length, ...tools);

const post = (body: object, user = 'user-1') => request(createApp()).post('/api/chat').set('x-test-user', user).send(body);

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.MODEL;
  currentModel = new MockLanguageModelV4({ doStream: [textStep('ok')] });
  mockSearchHistory.mockResolvedValue([]);
  mockFindMany.mockResolvedValue([]);
  useTools();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/chat — input validation', () => {
  it('returns 400 when message field is absent', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(res.body.detail).toBeTruthy();
  });

  it('returns 400 when message is not a string', async () => {
    const res = await post({ message: 123 });
    expect(res.status).toBe(400);
  });

  it('returns 400 when message is an empty string', async () => {
    const res = await post({ message: '' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/chat — SSE setup', () => {
  it('sets Content-Type: text/event-stream', async () => {
    const res = await post({ message: 'hi' });
    expect(res.headers['content-type']).toContain('text/event-stream');
  });

  it('sets Cache-Control: no-cache', async () => {
    const res = await post({ message: 'hi' });
    expect(res.headers['cache-control']).toBe('no-cache');
  });
});

describe('POST /api/chat — streaming', () => {
  it('streams token events then sends done', async () => {
    currentModel = new MockLanguageModelV4({ doStream: [textStep('Hello', ' world')] });
    const events = parseSSE((await post({ message: 'hi' })).text);

    expect(events.filter((e) => e.type === 'token').map((e) => e.content)).toEqual(['Hello', ' world']);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('done is always the very last SSE event', async () => {
    const events = parseSSE((await post({ message: 'test' })).text);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('sends done when the model returns no text', async () => {
    currentModel = new MockLanguageModelV4({ doStream: [textStep()] });
    const events = parseSSE((await post({ message: 'test' })).text);

    expect(events.some((e) => e.type === 'token')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('includes system prompt and user message in the LLM call', async () => {
    await post({ message: 'What is AAPL?' });

    const prompt = currentModel.doStreamCalls[0].prompt;
    expect(prompt[0]).toEqual({ role: 'system', content: 'You are a stock assistant.' });
    expect(prompt.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'What is AAPL?' }] });
  });

  it('prepends conversation history to the message list', async () => {
    await post({
      message: 'Follow-up',
      history: [
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer' },
      ],
    });

    const prompt = currentModel.doStreamCalls[0].prompt;
    expect(prompt.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(JSON.stringify(prompt)).toContain('First answer');
  });

  it('sends context_retrieved before tokens', async () => {
    mockSearchHistory.mockResolvedValue([
      { symbol: 'AAPL', section: null, date: '2026-01-01', sentiment: 'Bullish', price: 1, text: 'a' },
      { symbol: 'NVDA', section: null, date: '2026-01-02', sentiment: 'Bearish', price: 2, text: 'b' },
    ]);
    const events = parseSSE((await post({ message: 'hi' })).text);

    const ctx = events.findIndex((e) => e.type === 'context_retrieved');
    expect(events[ctx]).toEqual({ type: 'context_retrieved', count: 2 });
    expect(ctx).toBeLessThan(events.findIndex((e) => e.type === 'token'));
  });
});

describe('POST /api/chat — model selection', () => {
  it('uses MODEL to pick the model, defaulting to gemini-2.5-flash', async () => {
    await post({ message: 'hi' });
    expect(mockGetLanguageModel).toHaveBeenCalledWith('gemini-2.5-flash');

    process.env.MODEL = 'claude-x';
    currentModel = new MockLanguageModelV4({ doStream: [textStep('ok')] });
    await post({ message: 'hi' });
    expect(mockGetLanguageModel).toHaveBeenLastCalledWith('claude-x');
  });

  it('sends maxOutputTokens 4096 only for claude models', async () => {
    await post({ message: 'hi' });
    expect(currentModel.doStreamCalls[0].maxOutputTokens).toBeUndefined();

    process.env.MODEL = 'claude-x';
    currentModel = new MockLanguageModelV4({ doStream: [textStep('ok')] });
    await post({ message: 'hi' });
    expect(currentModel.doStreamCalls[0].maxOutputTokens).toBe(4096);
  });
});

describe('POST /api/chat — tool calls', () => {
  beforeEach(() => {
    useTools(fundamentalsTool);
    currentModel = new MockLanguageModelV4({
      doStream: [toolStep('get_stock_fundamentals', { symbol: 'AAPL' }), textStep('AAPL looks fine')],
    });
  });

  it('emits tool_start and tool_done, calls the tool, ends with done', async () => {
    fundamentalsExecute.mockResolvedValue({ price: 200 });
    const events = parseSSE((await post({ message: 'How is AAPL?' })).text);

    expect(fundamentalsExecute).toHaveBeenCalledWith({ symbol: 'AAPL' }, { userId: 'user-1' });
    expect(events.map((e) => e.type)).toEqual(['context_retrieved', 'tool_start', 'tool_done', 'token', 'done']);
    expect(events[1]).toEqual({ type: 'tool_start', name: 'get_stock_fundamentals' });
    expect(events[2]).toEqual({ type: 'tool_done', name: 'get_stock_fundamentals' });
  });

  it('passes tool result back to LLM in the second call', async () => {
    fundamentalsExecute.mockResolvedValue({ price: 200 });
    await post({ message: 'How is AAPL?' });

    expect(currentModel.doStreamCalls).toHaveLength(2);
    expect(JSON.stringify(currentModel.doStreamCalls[1].prompt)).toContain('"value":{"price":200}');
  });

  it('stream still terminates when the tool throws', async () => {
    fundamentalsExecute.mockRejectedValue(new Error('upstream down'));
    const events = parseSSE((await post({ message: 'How is AAPL?' })).text);

    expect(events.some((e) => e.type === 'tool_done')).toBe(true);
    expect(JSON.stringify(currentModel.doStreamCalls[1].prompt)).toContain('upstream down');
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it("passes each request's userId to the tools", async () => {
    fundamentalsExecute.mockResolvedValue({ price: 1 });
    await post({ message: 'How is AAPL?' }, 'alice');
    currentModel = new MockLanguageModelV4({
      doStream: [toolStep('get_stock_fundamentals', { symbol: 'AAPL' }), textStep('ok')],
    });
    await post({ message: 'How is AAPL?' }, 'bob');

    expect(fundamentalsExecute.mock.calls.map((c) => c[1])).toEqual([{ userId: 'alice' }, { userId: 'bob' }]);
  });

  it('does not start MCP servers', async () => {
    fundamentalsExecute.mockResolvedValue({ price: 1 });
    await post({ message: 'How is AAPL?' });
    expect(mockCreateUserMCPManager).not.toHaveBeenCalled();
  });

  it('chat can use store_analysis', async () => {
    useTools(fundamentalsTool, storeTool);
    currentModel = new MockLanguageModelV4({ doStream: [textStep('ok')] });
    await post({ message: 'hi' });

    const names = (currentModel.doStreamCalls[0].tools ?? []).map((t) => t.name);
    expect(names).toEqual(['get_stock_fundamentals', 'store_analysis']);
  });
});

describe('POST /api/chat — error handling (no stall guarantee)', () => {
  const failingModel = (error: unknown) =>
    new MockLanguageModelV4({ doStream: async () => { throw error; } });

  it('sends error event when LLM API throws — stream does not hang', async () => {
    currentModel = failingModel(new Error('Rate limit exceeded'));
    const events = parseSSE((await post({ message: 'test' })).text);
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  it('sends a friendly message (not the raw error) when the provider is out of credits', async () => {
    currentModel = failingModel(
      new APICallError({
        message: '402 status code (no body)',
        url: 'https://x',
        requestBodyValues: {},
        statusCode: 402,
        isRetryable: false,
      }),
    );
    const errorEvent = parseSSE((await post({ message: 'test' })).text).find((e) => e.type === 'error');

    expect(errorEvent?.message).toContain('out of credits');
    expect(errorEvent?.message).not.toContain('402 status code');
  });

  it('sends error event when the watchlist lookup rejects — stream does not hang', async () => {
    mockFindMany.mockRejectedValue(new Error('database unavailable'));
    const events = parseSSE((await post({ message: 'test' })).text);
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  it('stream always ends with done or error', async () => {
    // The frontend only clears streaming=true when it receives 'done' or 'error'.
    currentModel = failingModel(new Error('Network failure'));
    const events = parseSSE((await post({ message: 'test' })).text);
    expect(['done', 'error']).toContain(events.at(-1)?.type);
  });

  it('error event includes a human-readable message', async () => {
    currentModel = failingModel(new Error('503 Service Unavailable'));
    const errorEvent = parseSSE((await post({ message: 'test' })).text).find((e) => e.type === 'error') as any;

    expect(typeof errorEvent?.message).toBe('string');
    expect(errorEvent.message.length).toBeGreaterThan(0);
  });
});
