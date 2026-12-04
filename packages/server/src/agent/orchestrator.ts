import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';
import type { LanguageModel } from 'ai';
import { MCPClientManager } from './mcp-client.js';
import { SYSTEM_PROMPT } from './prompts.js';
import { createSubmitStockAnalysisTool } from './tool-schemas.js';
import { getLanguageModel, isAnthropicModel, mcpToolsToAiSdk, runAgent } from '../llm/index.js';

const MAX_TOOL_ITERATIONS = 30;
const TOOL_TIMEOUT_MS = 30_000;
const OVERALL_TIMEOUT_MS = 10 * 60 * 1000;
const ANTHROPIC_MAX_OUTPUT_TOKENS = 8192;

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVERS_DIR = join(__dirname, '..', 'servers');
const DEFAULT_MODEL = 'gemini-2.5-flash';

function getModel(): string {
  return process.env.MODEL ?? DEFAULT_MODEL;
}

export class StockAnalysisOrchestrator {
  model: string;
  private languageModel: LanguageModel | null;
  private mcpManager: MCPClientManager;
  private externalManager: boolean;
  private userId: string;
  private structuredPayloads = new Map<string, unknown>();

  constructor(options?: {
    languageModel?: LanguageModel;
    mcpManager?: MCPClientManager;
    model?: string;
    userId?: string;
  }) {
    this.model = options?.model ?? getModel();
    this.languageModel = options?.languageModel ?? null;
    this.externalManager = options?.mcpManager !== undefined;
    this.mcpManager = options?.mcpManager ?? new MCPClientManager();
    this.userId = options?.userId ?? '';
  }

  async setup(): Promise<void> {
    this.languageModel ??= getLanguageModel(this.model);

    if (!this.mcpManager.isConnected()) {
      const env = { ...process.env } as Record<string, string>;
      if (this.userId) {
        env.ANALYSIS_USER_ID = this.userId;
      }
      await this.mcpManager.connectServer(
        'news', 'node', [join(SERVERS_DIR, 'news-server.js')], env,
      );
      await this.mcpManager.connectServer(
        'fundamentals', 'node', [join(SERVERS_DIR, 'fundamentals-server.js')], env,
      );
      await this.mcpManager.connectServer(
        'history', 'node', [join(SERVERS_DIR, 'history-server.js')], env,
      );
    }
  }

  async analyzeWatchlist(watchlist: Array<{ symbol: string }>): Promise<{ report: string; structuredPayloads: Map<string, unknown> }> {
    this.structuredPayloads.clear();
    this.languageModel ??= getLanguageModel(this.model);

    let iteration = 0;
    const tools = {
      ...mcpToolsToAiSdk(this.mcpManager, {
        exclude: ['store_analysis', 'submit_stock_analysis'],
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

  async cleanup(): Promise<void> {
    // Don't clean up externally-provided managers (e.g. persistent singleton)
    if (!this.externalManager) {
      await this.mcpManager.cleanup();
    }
  }
}
