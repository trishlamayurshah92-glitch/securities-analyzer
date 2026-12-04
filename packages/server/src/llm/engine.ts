import { generateText, isStepCount, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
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

/**
 * Runs the agentic tool loop to completion and returns the final text.
 * The settings mirror the hand-written loops it replaces: no automatic retries,
 * tools run one at a time, a hard step limit and an overall timeout.
 */
export async function runAgent(opts: RunAgentOptions): Promise<{ text: string; steps: number }> {
  const t0 = Date.now();
  logger.info('llm_run_start', { engine: 'ai-sdk', model: opts.modelName, max_steps: opts.maxSteps });
  try {
    const result = await generateText({
      model: opts.model,
      system: opts.system,
      messages: opts.messages,
      tools: opts.tools,
      maxRetries: 0,
      toolCallConcurrency: 1,
      stopWhen: isStepCount(opts.maxSteps),
      maxOutputTokens: opts.maxOutputTokens,
      abortSignal: AbortSignal.timeout(opts.timeoutMs),
      prepareStep: ({ stepNumber }) => {
        opts.onStep?.(stepNumber + 1);
        return undefined;
      },
    });

    if (result.finishReason === 'tool-calls' && result.steps.length >= opts.maxSteps) {
      throw new ToolLoopError(`Exceeded maximum tool iterations (${opts.maxSteps})`);
    }
    logger.info('llm_run_done', {
      engine: 'ai-sdk',
      model: opts.modelName,
      steps: result.steps.length,
      duration_ms: Date.now() - t0,
    });
    return { text: result.text, steps: result.steps.length };
  } catch (e) {
    if (e instanceof DOMException && e.name === 'TimeoutError') {
      throw new AnalysisTimeoutError(`Analysis timed out after ${opts.timeoutMs}ms`);
    }
    const providerError = classifyProviderError(e);
    if (providerError) {
      logger.error('llm_provider_error', {
        model: opts.modelName,
        code: providerError.code,
        upstream_status: providerError.upstreamStatus,
        error: String(e),
      });
      throw providerError;
    }
    throw e;
  }
}
