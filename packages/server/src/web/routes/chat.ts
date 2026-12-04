import { Router } from 'express';
import { createUserMCPManager } from '../../agent/mcp-singleton.js';
import { buildChatSystemPrompt } from '../../agent/chat-prompts.js';
import type { RagContextBlock } from '../../agent/chat-prompts.js';
import { prisma } from '../../lib/db.js';
import { searchHistoryBroadQuery } from '../../lib/vector-store.js';
import { getLanguageModel, isAnthropicModel, mcpToolsToAiSdk, streamAgent } from '../../llm/index.js';
import { LLMProviderError, classifyProviderError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';

export const chatRouter = Router();

const asyncHandler = (fn: Function) =>
  (req: any, res: any, next: any) =>
    Promise.resolve(fn(req, res, next)).catch(next);

type SSEEvent =
  | { type: 'token'; content: string }
  | { type: 'tool_start'; name: string }
  | { type: 'tool_done'; name: string }
  | { type: 'context_retrieved'; count: number }
  | { type: 'done' }
  | { type: 'error'; message: string };

function sendEvent(res: any, event: SSEEvent): void {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

chatRouter.post('/', asyncHandler(async (req: any, res: any) => {
  const { message, history = [] } = req.body;

  if (!message || typeof message !== 'string') {
    res.status(400).json({ detail: 'message is required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let mcpManager: Awaited<ReturnType<typeof createUserMCPManager>> | undefined;
  try {
    const userId = (req as any).userId as string;

    const [items, mcpManagerResult, ragMatches] = await Promise.all([
      prisma.watchlistItem.findMany({ where: { userId }, select: { symbol: true } }),
      createUserMCPManager(userId),
      searchHistoryBroadQuery(userId, message, 6),
    ]);
    mcpManager = mcpManagerResult;

    const watchlist = items.map((i) => i.symbol);

    sendEvent(res, { type: 'context_retrieved', count: ragMatches.length });

    const ragContext: RagContextBlock[] = ragMatches.map((m) => ({
      symbol: m.symbol,
      section: m.section,
      date: m.date,
      sentiment: m.sentiment,
      price: m.price,
      text: m.text,
    }));

    const systemPrompt = buildChatSystemPrompt(watchlist, ragContext);

    const model = process.env.MODEL ?? 'gemini-2.5-flash';
    const abort = new AbortController();
    res.on('close', () => abort.abort()); // client went away: stop the run

    await streamAgent({
      model: getLanguageModel(model),
      modelName: model,
      system: systemPrompt,
      messages: [
        ...history.map((m: { role: string; content: string }) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        })),
        { role: 'user', content: message },
      ],
      tools: mcpToolsToAiSdk(mcpManager, { timeoutMs: 30_000 }),
      maxSteps: 30,
      timeoutMs: 300_000,
      maxOutputTokens: isAnthropicModel(model) ? 4096 : undefined,
      onToken: (text) => sendEvent(res, { type: 'token', content: text }),
      onToolStart: (name) => sendEvent(res, { type: 'tool_start', name }),
      onToolDone: (name) => sendEvent(res, { type: 'tool_done', name }),
      abortSignal: abort.signal,
    });

    sendEvent(res, { type: 'done' });
  } catch (e) {
    // The engine has usually converted provider failures already; anything else is classified here.
    const providerError = e instanceof LLMProviderError ? e : classifyProviderError(e);
    logger.error('chat_failed', { code: providerError?.code ?? 'INTERNAL', error: String(e) });
    sendEvent(res, {
      type: 'error',
      message: providerError?.message ?? 'Chat failed due to an unexpected server error.',
    });
  } finally {
    res.end();
    await mcpManager?.cleanup();
  }
}));
