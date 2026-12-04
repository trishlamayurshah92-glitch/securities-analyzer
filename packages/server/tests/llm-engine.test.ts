import { describe, it, expect, vi } from 'vitest';
import { logger } from '../src/lib/logger.js';
import { tool, jsonSchema, APICallError } from 'ai';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { runAgent, streamAgent, type RunAgentOptions, type StreamAgentOptions } from '../src/llm/engine.js';
import { ToolLoopError, AnalysisTimeoutError, LLMProviderError } from '../src/lib/errors.js';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const toolCall = (id: string, name: string, input: unknown | string) => ({
  type: 'tool-call' as const,
  toolCallId: id,
  toolName: name,
  input: typeof input === 'string' ? input : JSON.stringify(input),
});
const toolStep = (...calls: ReturnType<typeof toolCall>[]) => ({
  content: calls,
  finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
  usage,
  warnings: [],
});
const textStep = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage,
  warnings: [],
});
const providerError = (statusCode: number) =>
  new APICallError({ message: `HTTP ${statusCode}`, url: 'https://x', requestBodyValues: {}, statusCode });

const echoTool = tool({
  description: 'echo',
  inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object' }),
  execute: async (input) => `echo:${JSON.stringify(input)}`,
});

function options(model: MockLanguageModelV4, overrides: Partial<RunAgentOptions> = {}): RunAgentOptions {
  return {
    model,
    modelName: 'mock-model',
    system: 'SYS',
    messages: [{ role: 'user', content: 'analyze' }],
    tools: { t: echoTool },
    maxSteps: 30,
    timeoutMs: 60_000,
    ...overrides,
  };
}

describe('runAgent', () => {
  it('runs tools then returns final text', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [toolStep(toolCall('c1', 't', { a: 1 })), textStep('report')] });
    const result = await runAgent(options(model));
    expect(result).toEqual({ text: 'report', steps: 2 });
    const toolMessages = model.doGenerateCalls[1].prompt.filter((m) => m.role === 'tool');
    expect(JSON.stringify(toolMessages)).toContain('echo:{\\"a\\":1}');
  });

  it('sends system prompt and uses maxRetries 0', async () => {
    const ok = new MockLanguageModelV4({ doGenerate: [textStep('done')] });
    await runAgent(options(ok));
    expect(ok.doGenerateCalls[0].prompt[0]).toEqual({ role: 'system', content: 'SYS' });

    let calls = 0;
    const failing = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        throw providerError(429);
      },
    });
    await expect(runAgent(options(failing))).rejects.toBeInstanceOf(LLMProviderError);
    expect(calls).toBe(1);
  });

  it('runs tool calls one at a time', async () => {
    const order: string[] = [];
    const slow = (name: string) =>
      tool({
        inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object' }),
        execute: async () => {
          order.push(`start:${name}`);
          await new Promise((r) => setTimeout(r, 20));
          order.push(`end:${name}`);
          return name;
        },
      });
    const model = new MockLanguageModelV4({
      doGenerate: [toolStep(toolCall('c1', 'a', {}), toolCall('c2', 'b', {})), textStep('done')],
    });
    await runAgent(options(model, { tools: { a: slow('a'), b: slow('b') } }));
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('throws ToolLoopError when the step limit is reached', async () => {
    let n = 0;
    const model = new MockLanguageModelV4({ doGenerate: async () => toolStep(toolCall(`c${n++}`, 't', {})) });
    const run = runAgent(options(model, { maxSteps: 3 }));
    await expect(run).rejects.toBeInstanceOf(ToolLoopError);
    await expect(run).rejects.toThrow('Exceeded maximum tool iterations (3)');
  });

  it('throws AnalysisTimeoutError on timeout', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: ({ abortSignal }) =>
        new Promise((_, reject) => abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))),
    });
    const run = runAgent(options(model, { timeoutMs: 50 }));
    await expect(run).rejects.toBeInstanceOf(AnalysisTimeoutError);
    await expect(run).rejects.toThrow('Analysis timed out after 50ms');
  });

  it('maps a provider error after a tool step', async () => {
    let n = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (n++ === 0) return toolStep(toolCall('c1', 't', {}));
        throw providerError(402);
      },
    });
    const run = runAgent(options(model));
    await expect(run).rejects.toBeInstanceOf(LLMProviderError);
    await expect(run).rejects.toMatchObject({ code: 'LLM_QUOTA_EXCEEDED' });
  });

  it('rethrows non-provider errors unchanged', async () => {
    const weird = new Error('weird');
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw weird;
      },
    });
    await expect(runAgent(options(model))).rejects.toBe(weird);
  });

  it('unknown tool or malformed input does not end the run', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [toolStep(toolCall('c1', 'nope', {}), toolCall('c2', 't', '{bad')), textStep('done')],
    });
    const result = await runAgent(options(model));
    expect(result.text).toBe('done');
    const results = model.doGenerateCalls[1].prompt
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.content as Array<{ output: { type: string } }>);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.output.type)).toEqual(['error-text', 'error-text']);
  });

  it('logs llm_run_start and llm_run_done with engine ai-sdk', async () => {
    const info = vi.spyOn(logger, 'info');
    const model = new MockLanguageModelV4({ doGenerate: [toolStep(toolCall('c1', 't', {})), textStep('done')] });
    await runAgent(options(model));
    expect(info).toHaveBeenCalledWith('llm_run_start', expect.objectContaining({ engine: 'ai-sdk', model: 'mock-model' }));
    expect(info).toHaveBeenCalledWith(
      'llm_run_done',
      expect.objectContaining({ engine: 'ai-sdk', model: 'mock-model', steps: 2, duration_ms: expect.any(Number) }),
    );
    info.mockRestore();
  });

  it('calls onStep with 1-based step numbers', async () => {
    const steps: number[] = [];
    const model = new MockLanguageModelV4({ doGenerate: [toolStep(toolCall('c1', 't', {})), textStep('done')] });
    await runAgent(options(model, { onStep: (n) => steps.push(n) }));
    expect(steps).toEqual([1, 2]);
  });
});

describe('streamAgent', () => {
  type Part = Record<string, unknown>;
  const streamOf = (...parts: Part[]) => ({
    stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as never[]),
  });
  const textParts = (...deltas: string[]): Part[] => [
    { type: 'text-start', id: '1' },
    ...deltas.map((delta) => ({ type: 'text-delta', id: '1', delta })),
    { type: 'text-end', id: '1' },
  ];
  const finish = (unified: 'stop' | 'tool-calls'): Part => ({ type: 'finish', finishReason: { unified, raw: unified }, usage });

  function streamOptions(model: MockLanguageModelV4, overrides: Partial<StreamAgentOptions> = {}) {
    const events: string[] = [];
    const opts: StreamAgentOptions = {
      model,
      modelName: 'mock-model',
      system: 'SYS',
      messages: [{ role: 'user', content: 'hi' }],
      tools: { t: echoTool },
      maxSteps: 30,
      timeoutMs: 60_000,
      onToken: (text) => events.push(`token:${text}`),
      onToolStart: (name) => events.push(`start:${name}`),
      onToolDone: (name) => events.push(`done:${name}`),
      ...overrides,
    };
    return { opts, events };
  }

  it('streams text deltas to onToken in order', async () => {
    const model = new MockLanguageModelV4({ doStream: [streamOf(...textParts('Hel', 'lo'), finish('stop'))] });
    const { opts, events } = streamOptions(model);
    await streamAgent(opts);
    expect(events).toEqual(['token:Hel', 'token:lo']);
  });

  it('emits tool start/done around each tool execution, one at a time', async () => {
    const log: string[] = [];
    const logging = (name: string) =>
      tool({
        inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object' }),
        execute: async () => {
          log.push(`exec:${name}`);
          await new Promise((r) => setTimeout(r, 10));
          return name;
        },
      });
    const model = new MockLanguageModelV4({
      doStream: [streamOf(toolCall('c1', 'a', {}), toolCall('c2', 'b', {}), finish('tool-calls')), streamOf(...textParts('ok'), finish('stop'))],
    });
    const { opts } = streamOptions(model, {
      tools: { a: logging('a'), b: logging('b') },
      onToolStart: (n) => log.push(`start:${n}`),
      onToolDone: (n) => log.push(`done:${n}`),
    });
    await streamAgent(opts);
    expect(log).toEqual(['start:a', 'exec:a', 'done:a', 'start:b', 'exec:b', 'done:b']);
  });

  it('sends tool results back to the model', async () => {
    const model = new MockLanguageModelV4({
      doStream: [streamOf(toolCall('c1', 't', { q: 1 }), finish('tool-calls')), streamOf(...textParts('ok'), finish('stop'))],
    });
    await streamAgent(streamOptions(model).opts);
    expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('echo:{\\"q\\":1}');
  });

  it('maps a provider error into LLMProviderError', async () => {
    let n = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (n++ === 0) return streamOf(toolCall('c1', 't', {}), finish('tool-calls'));
        throw providerError(402);
      },
    });
    const run = streamAgent(streamOptions(model).opts);
    await expect(run).rejects.toBeInstanceOf(LLMProviderError);
    await expect(run).rejects.toMatchObject({ code: 'LLM_QUOTA_EXCEEDED' });
  });

  it('throws ToolLoopError at the step limit', async () => {
    let n = 0;
    const model = new MockLanguageModelV4({ doStream: async () => streamOf(toolCall(`c${n++}`, 't', {}), finish('tool-calls')) });
    const run = streamAgent(streamOptions(model, { maxSteps: 2 }).opts);
    await expect(run).rejects.toBeInstanceOf(ToolLoopError);
    await expect(run).rejects.toThrow('Exceeded maximum tool iterations (2)');
  });

  it('throws AnalysisTimeoutError on timeout', async () => {
    const model = new MockLanguageModelV4({
      doStream: ({ abortSignal }) =>
        new Promise((_, reject) => abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))),
    });
    const run = streamAgent(streamOptions(model, { timeoutMs: 50 }).opts);
    await expect(run).rejects.toBeInstanceOf(AnalysisTimeoutError);
    await expect(run).rejects.toThrow('Chat timed out after 50ms');
  });

  it("stops when the caller's abortSignal fires", async () => {
    const controller = new AbortController();
    const model = new MockLanguageModelV4({
      doStream: ({ abortSignal }) =>
        new Promise((_, reject) => abortSignal?.addEventListener('abort', () => reject(abortSignal.reason))),
    });
    setTimeout(() => controller.abort(), 20);
    await expect(streamAgent(streamOptions(model, { abortSignal: controller.signal }).opts)).rejects.toBeDefined();
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it('logs llm_run_start and llm_run_done with engine ai-sdk', async () => {
    const info = vi.spyOn(logger, 'info');
    const model = new MockLanguageModelV4({ doStream: [streamOf(...textParts('x'), finish('stop'))] });
    await streamAgent(streamOptions(model).opts);
    expect(info).toHaveBeenCalledWith('llm_run_start', expect.objectContaining({ engine: 'ai-sdk', model: 'mock-model' }));
    expect(info).toHaveBeenCalledWith('llm_run_done', expect.objectContaining({ engine: 'ai-sdk', steps: 1 }));
    info.mockRestore();
  });
});
