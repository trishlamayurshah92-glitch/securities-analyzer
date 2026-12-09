import 'dotenv/config';
import type { LanguageModel } from 'ai';
import { SYSTEM_PROMPT } from './prompts.js';
import { createSubmitStockAnalysisTool } from './tool-schemas.js';
import { allTools, type AnyAppTool } from '../tools/index.js';
import { appToolsToAiSdk, getLanguageModel, isAnthropicModel, runAgent } from '../llm/index.js';

const MAX_TOOL_ITERATIONS = 30;
const TOOL_TIMEOUT_MS = 30_000;
const OVERALL_TIMEOUT_MS = 10 * 60 * 1000;
const ANTHROPIC_MAX_OUTPUT_TOKENS = 8192;

const DEFAULT_MODEL = 'gemini-2.5-flash';

function getModel(): string {
  return process.env.MODEL ?? DEFAULT_MODEL;
}

export class StockAnalysisOrchestrator {
  model: string;
  private languageModel: LanguageModel | null;
  private tools: AnyAppTool[];
  private userId: string;
  private structuredPayloads = new Map<string, unknown>();

  constructor(options?: {
    languageModel?: LanguageModel;
    /** The tools the agent may call; defaults to every in-process tool. */
    tools?: AnyAppTool[];
    model?: string;
    userId?: string;
  }) {
    this.model = options?.model ?? getModel();
    this.languageModel = options?.languageModel ?? null;
    this.tools = options?.tools ?? allTools;
    this.userId = options?.userId ?? '';
  }

  /** Resolves the language model. The tools run in-process, so there is nothing else to start. */
  async setup(): Promise<void> {
    this.languageModel ??= getLanguageModel(this.model);
  }

  async analyzeWatchlist(watchlist: Array<{ symbol: string }>): Promise<{ report: string; structuredPayloads: Map<string, unknown> }> {
    this.structuredPayloads.clear();
    this.languageModel ??= getLanguageModel(this.model);

    let iteration = 0;
    const tools = {
      ...appToolsToAiSdk(this.tools, {
        userId: this.userId,
        exclude: ['store_analysis'],
        timeoutMs: TOOL_TIMEOUT_MS,
        getIteration: () => iteration,
      }),
      submit_stock_analysis: createSubmitStockAnalysisTool((symbol, payload) => {
        this.structuredPayloads.set(symbol, payload);
      }),
    };

    const symbols = watchlist.map((s) => s.symbol).join(', ');
    const watchlistJson = JSON.stringify(watchlist, null, 2);
    const userMessage =
      `Analyze the following stocks from my watchlist: ${symbols}\n\n` +
      `Watchlist:\n${watchlistJson}\n\n` +
      'Please follow your workflow for each stock and produce a full report.';

    const { text } = await runAgent({
      model: this.languageModel,
      modelName: this.model,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMessage }],
      tools,
      maxSteps: MAX_TOOL_ITERATIONS,
      timeoutMs: OVERALL_TIMEOUT_MS,
      maxOutputTokens: isAnthropicModel(this.model) ? ANTHROPIC_MAX_OUTPUT_TOKENS : undefined,
      onStep: (step) => {
        iteration = step;
      },
    });

    return { report: text, structuredPayloads: this.structuredPayloads };
  }

  /** Kept for callers; nothing to release now that no MCP servers are started. */
  async cleanup(): Promise<void> {}
}
