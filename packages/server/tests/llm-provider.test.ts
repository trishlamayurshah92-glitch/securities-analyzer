import { describe, it, expect } from 'vitest';
import { getLanguageModel, isAnthropicModel } from '../src/llm/provider.js';
import { ConfigError } from '../src/lib/errors.js';

type ModelInfo = { provider: string; modelId: string };
const info = (m: unknown) => m as ModelInfo;

describe('getLanguageModel', () => {
  it('claude-* without GCP_PROJECT uses the Anthropic API', () => {
    const m = info(getLanguageModel('claude-sonnet-4-5', { ANTHROPIC_API_KEY: 'k' }));
    expect(m.provider).toBe('anthropic.messages');
    expect(m.modelId).toBe('claude-sonnet-4-5');
  });

  it('claude-* with GCP_PROJECT uses Claude on Vertex AI', () => {
    const m = info(getLanguageModel('claude-sonnet-4-5', { GCP_PROJECT: 'p' }));
    expect(m.provider).toBe('googleVertex.anthropic.messages');
  });

  it('gemini-* uses Google\'s OpenAI-compatible endpoint', () => {
    const m = info(getLanguageModel('gemini-2.5-flash', { GEMINI_API_KEY: 'k' }));
    expect(m.provider).toBe('gemini.chat');
    expect(m.modelId).toBe('gemini-2.5-flash');
  });

  it('gemini-* without GEMINI_API_KEY throws ConfigError', () => {
    expect(() => getLanguageModel('gemini-2.5-flash', {})).toThrow(ConfigError);
    expect(() => getLanguageModel('gemini-2.5-flash', {})).toThrow(
      'GEMINI_API_KEY environment variable is required for Gemini models.',
    );
  });

  it('other models use OpenAI Chat Completions, not the Responses API', () => {
    const m = info(getLanguageModel('gpt-4o-mini', { OPENAI_API_KEY: 'k' }));
    expect(m.provider).toBe('openai.chat');
  });
});

describe('isAnthropicModel', () => {
  it('is true for claude-* and false otherwise', () => {
    expect(isAnthropicModel('claude-x')).toBe(true);
    expect(isAnthropicModel('gemini-2.5-flash')).toBe(false);
    expect(isAnthropicModel('gpt-4o-mini')).toBe(false);
  });
});
