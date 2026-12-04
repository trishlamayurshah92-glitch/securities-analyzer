export class AppError extends Error {
  constructor(message: string, public readonly code: string, public readonly statusCode: number) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class ToolLoopError extends AppError {
  constructor(m: string) { super(m, 'TOOL_LOOP', 500); }
}

export class ToolTimeoutError extends AppError {
  constructor(m: string) { super(m, 'TOOL_TIMEOUT', 504); }
}

export class AnalysisTimeoutError extends AppError {
  constructor(m: string) { super(m, 'ANALYSIS_TIMEOUT', 504); }
}

export class ConfigError extends AppError {
  constructor(m: string) { super(m, 'CONFIG_ERROR', 500); }
}

export class NotFoundError extends AppError {
  constructor(m: string) { super(m, 'NOT_FOUND', 404); }
}

export class ValidationError extends AppError {
  constructor(m: string) { super(m, 'VALIDATION', 400); }
}

export class LLMProviderError extends AppError {
  constructor(m: string, code: string, statusCode: number, public readonly upstreamStatus?: number) {
    super(m, code, statusCode);
  }
}

const QUOTA_PATTERN = /quota|credit|billing|payment required|insufficient_quota|resource_exhausted/i;

/**
 * Maps an error thrown by an LLM/embedding SDK (OpenAI, Anthropic, Google) to a
 * user-facing LLMProviderError. Returns null for anything that isn't a provider failure.
 */
export function classifyProviderError(e: unknown): LLMProviderError | null {
  if (e instanceof AppError) return null;
  const err = e as { status?: unknown; message?: unknown; code?: unknown };
  const message = typeof err?.message === 'string' ? err.message : '';
  let status = typeof err?.status === 'number' ? err.status : undefined;
  // Google's SDK puts the status only in the message, e.g. "[402 Payment Required]"
  if (status === undefined) {
    const m = message.match(/\[(\d{3})[ \]]/);
    if (m) status = Number(m[1]);
  }

  if (status === 402 || (status === 429 && QUOTA_PATTERN.test(message))) {
    return new LLMProviderError(
      'The AI provider is out of credits or quota, so AI analysis and chat are unavailable. Watchlist, news and saved history still work.',
      'LLM_QUOTA_EXCEEDED', 503, status,
    );
  }
  if (status === 429) {
    return new LLMProviderError(
      'The AI provider is rate-limiting requests. Please try again in a minute.',
      'LLM_RATE_LIMITED', 429, status,
    );
  }
  if (status === 401 || status === 403) {
    return new LLMProviderError(
      'The AI provider rejected the API key. Check the server configuration.',
      'LLM_AUTH', 502, status,
    );
  }
  if ((status !== undefined && status >= 500) || err?.code === 'ECONNRESET' || /fetch failed|ENOTFOUND|ETIMEDOUT/.test(message)) {
    return new LLMProviderError(
      'The AI provider is temporarily unavailable. Please try again shortly.',
      'LLM_UNAVAILABLE', 503, status,
    );
  }
  return null;
}
