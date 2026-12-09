import { describe, it, expect, vi, afterEach } from 'vitest';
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

describe('getLanguageModel request routing', () => {
  const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }];

  /** Captures the URL and auth headers of the first HTTP request the model would make. */
  async function firstRequest(modelName: string, env: NodeJS.ProcessEnv) {
    let captured: { url: string; headers: Headers } | undefined;
    vi.stubGlobal('fetch', async (url: unknown, init?: { headers?: HeadersInit }) => {
      captured = { url: String(url), headers: new Headers(init?.headers) };
      throw new Error('request captured');
    });
    const model = getLanguageModel(modelName, env) as unknown as { doGenerate: (o: unknown) => Promise<unknown> };
    await model.doGenerate({ prompt }).catch(() => {});
    return captured!;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gemini-* calls Google's OpenAI-compatible endpoint with GEMINI_API_KEY", async () => {
    const req = await firstRequest('gemini-2.5-flash', { GEMINI_API_KEY: 'gk' });
    expect(req.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(req.headers.get('authorization')).toBe('Bearer gk');
  });

  it('OPENAI_BASE_URL overrides the Gemini endpoint', async () => {
    const req = await firstRequest('gemini-2.5-flash', { GEMINI_API_KEY: 'gk', OPENAI_BASE_URL: 'https://proxy.example/v1/' });
    expect(req.url).toBe('https://proxy.example/v1/chat/completions');
  });

  it('claude-* sends ANTHROPIC_API_KEY to the Anthropic API', async () => {
    const req = await firstRequest('claude-x', { ANTHROPIC_API_KEY: 'ak' });
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers.get('x-api-key')).toBe('ak');
  });

  it('other models honour OPENAI_BASE_URL (Groq etc.) with OPENAI_API_KEY', async () => {
    const req = await firstRequest('llama-3.3-70b', { OPENAI_API_KEY: 'ok', OPENAI_BASE_URL: 'https://groq.example/openai/v1' });
    expect(req.url).toBe('https://groq.example/openai/v1/chat/completions');
    expect(req.headers.get('authorization')).toBe('Bearer ok');
  });

  // Vertex fetches Google credentials before any request, so check the endpoint it builds instead.
  const vertexBaseURL = (env: NodeJS.ProcessEnv) =>
    (getLanguageModel('claude-x', env) as unknown as { config: { baseURL: string } }).config.baseURL;

  it('Vertex uses GCP_PROJECT and GCP_REGION', () => {
    expect(vertexBaseURL({ GCP_PROJECT: 'proj', GCP_REGION: 'europe-west1' })).toBe(
      'https://europe-west1-aiplatform.googleapis.com/v1/projects/proj/locations/europe-west1/publishers/anthropic/models',
    );
  });

  it('Vertex region defaults to us-central1', () => {
    expect(vertexBaseURL({ GCP_PROJECT: 'proj' })).toContain('/locations/us-central1/');
  });
});
