import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createOpenAI } from '@ai-sdk/openai';
import { ConfigError } from '../lib/errors.js';

const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';

export function isAnthropicModel(modelName: string): boolean {
  return modelName.startsWith('claude-');
}

/**
 * Turns a model name (the MODEL env var) into an AI SDK LanguageModel:
 * - claude-*  → Claude on Vertex AI when GCP_PROJECT is set, otherwise the Anthropic API
 * - gemini-*  → Google's OpenAI-compatible endpoint (same endpoint the app has always used)
 * - anything else → an OpenAI Chat Completions model (OPENAI_BASE_URL for Groq etc.)
 */
export function getLanguageModel(modelName: string, env: NodeJS.ProcessEnv = process.env): LanguageModel {
  if (isAnthropicModel(modelName)) {
    if (env.GCP_PROJECT) {
      return createVertexAnthropic({
        project: env.GCP_PROJECT,
        location: env.GCP_REGION ?? 'us-central1',
      })(modelName);
    }
    return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(modelName);
  }

  if (modelName.startsWith('gemini-')) {
    const apiKey = env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new ConfigError('GEMINI_API_KEY environment variable is required for Gemini models.');
    }
    return createOpenAICompatible({
      name: 'gemini',
      baseURL: env.OPENAI_BASE_URL ?? GEMINI_OPENAI_BASE_URL,
      apiKey,
    }).chatModel(modelName);
  }

  // .chat() keeps the Chat Completions API the app has always used (the default is the Responses API).
  return createOpenAI({ apiKey: env.OPENAI_API_KEY, baseURL: env.OPENAI_BASE_URL }).chat(modelName);
}
