import {
  generateText,
  streamText,
  isStepCount,
  type FinishReason,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import { AnalysisTimeoutError, ToolLoopError, classifyProviderError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export interface RunAgentOptions {
  model: LanguageModel;
  /** The MODEL name, for logs. */
  modelName: string;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  /** Maximum model calls; still wanting tools after this many throws ToolLoopError. */
  maxSteps: number;
  /** Overall time limit for the whole run; exceeding it throws AnalysisTimeoutError. */
  timeoutMs: number;
  maxOutputTokens?: number;
  /** Called before each model call with the 1-based step number. */
  onStep?: (stepNumber: number) => void;
}

export interface StreamAgentOptions extends Omit<RunAgentOptions, 'onStep'> {
  onToken: (text: string) => void;
  onToolStart: (toolName: string) => void;
  onToolDone: (toolName: string) => void;
  /** Extra cancellation (e.g. the client disconnected); combined with the timeout. */
  abortSignal?: AbortSignal;
}

/**
 * Runs the agentic tool loop to completion and returns the final text.
 * The settings mirror the hand-written loops it replaces: no automatic retries,
 * tools run one at a time, a hard step limit and an overall timeout.
 */
export async function runAgent(opts: RunAgentOptions): Promise<{ text: string; steps: number }> {
  const t0 = logStart(opts);
  try {
    const result = await generateText({
      ...sharedSettings(opts),
      abortSignal: AbortSignal.timeout(opts.timeoutMs),
      prepareStep: ({ stepNumber }) => {
        opts.onStep?.(stepNumber + 1);
        return undefined;
      },
    });
    checkStepLimit(result.finishReason, result.steps.length, opts.maxSteps);
    logDone(opts, result.steps.length, t0);
    return { text: result.text, steps: result.steps.length };
  } catch (e) {
    throw mapError(e, opts, `Analysis timed out after ${opts.timeoutMs}ms`);
  }
}

/**
 * Streaming variant for chat: text arrives through onToken as it is generated, and
 * onToolStart/onToolDone wrap each tool execution (tools still run one at a time).
 */
export async function streamAgent(opts: StreamAgentOptions): Promise<void> {
  const t0 = logStart(opts);
  const signals = [AbortSignal.timeout(opts.timeoutMs), ...(opts.abortSignal ? [opts.abortSignal] : [])];
  try {
    const result = streamText({
      ...sharedSettings({ ...opts, tools: withToolEvents(opts.tools, opts.onToolStart, opts.onToolDone) }),
      abortSignal: AbortSignal.any(signals),
      onError: () => {}, // errors are surfaced from the stream parts below
    });

    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') opts.onToken(part.text);
      else if (part.type === 'error') throw part.error;
    }

    const steps = (await result.steps).length;
    checkStepLimit(await result.finishReason, steps, opts.maxSteps);
    logDone(opts, steps, t0);
  } catch (e) {
    throw mapError(e, opts, `Chat timed out after ${opts.timeoutMs}ms`);
  }
}

function sharedSettings(opts: Omit<RunAgentOptions, 'onStep'>) {
  return {
    model: opts.model,
    system: opts.system,
    messages: opts.messages,
    tools: opts.tools,
    maxRetries: 0,
    toolCallConcurrency: 1,
    stopWhen: isStepCount(opts.maxSteps),
    maxOutputTokens: opts.maxOutputTokens,
  };
}

function withToolEvents(tools: ToolSet, onStart: (name: string) => void, onDone: (name: string) => void): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const execute = t.execute;
    wrapped[name] = execute
      ? {
          ...t,
          execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
            onStart(name);
            try {
              return await execute(input, options);
            } finally {
              onDone(name);
            }
          },
        }
      : t;
  }
  return wrapped;
}

function checkStepLimit(finishReason: FinishReason, steps: number, maxSteps: number): void {
  if (finishReason === 'tool-calls' && steps >= maxSteps) {
    throw new ToolLoopError(`Exceeded maximum tool iterations (${maxSteps})`);
  }
}

function logStart(opts: { modelName: string; maxSteps: number }): number {
  logger.info('llm_run_start', { engine: 'ai-sdk', model: opts.modelName, max_steps: opts.maxSteps });
  return Date.now();
}

function logDone(opts: { modelName: string }, steps: number, t0: number): void {
  logger.info('llm_run_done', { engine: 'ai-sdk', model: opts.modelName, steps, duration_ms: Date.now() - t0 });
}

function mapError(e: unknown, opts: { modelName: string }, timeoutMessage: string): unknown {
  if (e instanceof DOMException && e.name === 'TimeoutError') {
    return new AnalysisTimeoutError(timeoutMessage);
  }
  const providerError = classifyProviderError(e);
  if (providerError) {
    logger.error('llm_provider_error', {
      model: opts.modelName,
      code: providerError.code,
      upstream_status: providerError.upstreamStatus,
      error: String(e),
    });
    return providerError;
  }
  return e;
}
