import { describe, it, expect, vi } from 'vitest';
import { logger } from '../src/lib/logger.js';
import { tool, jsonSchema, APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { runAgent, type RunAgentOptions } from '../src/llm/engine.js';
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
