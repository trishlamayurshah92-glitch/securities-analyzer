import { describe, it, expect } from 'vitest';
import {
  AppError,
  ToolLoopError,
  ToolTimeoutError,
  AnalysisTimeoutError,
  ConfigError,
  NotFoundError,
  ValidationError,
  LLMProviderError,
  classifyProviderError,
} from '../src/lib/errors.js';

describe('Error classes', () => {
  it('ToolLoopError has statusCode 500 and code TOOL_LOOP', () => {
    const err = new ToolLoopError('too many iterations');
    expect(err.statusCode).toBe(500);
    expect(err.code).toBe('TOOL_LOOP');
  });

  it('ToolTimeoutError has statusCode 504 and code TOOL_TIMEOUT', () => {
    const err = new ToolTimeoutError('timed out');
    expect(err.statusCode).toBe(504);
    expect(err.code).toBe('TOOL_TIMEOUT');
  });

  it('AnalysisTimeoutError has statusCode 504 and code ANALYSIS_TIMEOUT', () => {
    const err = new AnalysisTimeoutError('analysis timed out');
    expect(err.statusCode).toBe(504);
    expect(err.code).toBe('ANALYSIS_TIMEOUT');
  });

  it('ConfigError has statusCode 500 and code CONFIG_ERROR', () => {
    const err = new ConfigError('missing key');
    expect(err.statusCode).toBe(500);
    expect(err.code).toBe('CONFIG_ERROR');
  });

  it('NotFoundError has statusCode 404 and code NOT_FOUND', () => {
    const err = new NotFoundError('resource missing');
    expect(err.statusCode).toBe(404);
    expect(err.code).toBe('NOT_FOUND');
  });

  it('ValidationError has statusCode 400 and code VALIDATION', () => {
    const err = new ValidationError('invalid input');
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('VALIDATION');
  });

  it('all errors are instanceof AppError', () => {
    expect(new ToolLoopError('x')).toBeInstanceOf(AppError);
    expect(new ToolTimeoutError('x')).toBeInstanceOf(AppError);
    expect(new AnalysisTimeoutError('x')).toBeInstanceOf(AppError);
    expect(new ConfigError('x')).toBeInstanceOf(AppError);
    expect(new NotFoundError('x')).toBeInstanceOf(AppError);
    expect(new ValidationError('x')).toBeInstanceOf(AppError);
  });

  it('all errors are instanceof Error', () => {
    expect(new ToolLoopError('x')).toBeInstanceOf(Error);
    expect(new ToolTimeoutError('x')).toBeInstanceOf(Error);
    expect(new AnalysisTimeoutError('x')).toBeInstanceOf(Error);
    expect(new ConfigError('x')).toBeInstanceOf(Error);
    expect(new NotFoundError('x')).toBeInstanceOf(Error);
    expect(new ValidationError('x')).toBeInstanceOf(Error);
  });

  it('error message is preserved', () => {
    const err = new NotFoundError('my message');
    expect(err.message).toBe('my message');
  });
});

describe('classifyProviderError', () => {
  const apiError = (status: number, message = `${status} status code (no body)`) =>
    Object.assign(new Error(message), { status });

  it('maps OpenAI-compatible 402 (Gemini credits depleted) to LLM_QUOTA_EXCEEDED', () => {
    const err = classifyProviderError(apiError(402));
    expect(err).toBeInstanceOf(LLMProviderError);
    expect(err?.code).toBe('LLM_QUOTA_EXCEEDED');
    expect(err?.statusCode).toBe(503);
    expect(err?.upstreamStatus).toBe(402);
  });

  it('reads the status from Google SDK messages that have no status field', () => {
    const err = classifyProviderError(new Error(
      '[GoogleGenerativeAI Error]: Error fetching from https://...: [402 Payment Required] Your prepayment credits are depleted.',
    ));
    expect(err?.code).toBe('LLM_QUOTA_EXCEEDED');
  });

  it('treats a 429 mentioning quota as quota exhaustion', () => {
    expect(classifyProviderError(apiError(429, 'You exceeded your current quota'))?.code).toBe('LLM_QUOTA_EXCEEDED');
  });

  it('treats a plain 429 as rate limiting', () => {
    const err = classifyProviderError(apiError(429, 'Too many requests'));
    expect(err?.code).toBe('LLM_RATE_LIMITED');
    expect(err?.statusCode).toBe(429);
  });

  it('maps 401/403 to LLM_AUTH', () => {
    expect(classifyProviderError(apiError(401))?.code).toBe('LLM_AUTH');
    expect(classifyProviderError(apiError(403))?.code).toBe('LLM_AUTH');
  });

  it('maps 5xx and network failures to LLM_UNAVAILABLE', () => {
    expect(classifyProviderError(apiError(500))?.code).toBe('LLM_UNAVAILABLE');
    expect(classifyProviderError(new TypeError('fetch failed'))?.code).toBe('LLM_UNAVAILABLE');
  });

  it('returns null for app errors and unrelated errors', () => {
    expect(classifyProviderError(new ToolLoopError('loop'))).toBeNull();
    expect(classifyProviderError(new Error('Cannot read properties of undefined'))).toBeNull();
    expect(classifyProviderError(apiError(400))).toBeNull();
  });
});

describe('classifyProviderError with AI SDK errors', () => {
  const apiErr = (statusCode: number, message = 'x') => ({ name: 'AI_APICallError', statusCode, message });

  it('402 statusCode → LLM_QUOTA_EXCEEDED', () => {
    expect(classifyProviderError(apiErr(402))?.code).toBe('LLM_QUOTA_EXCEEDED');
  });

  it('429 statusCode with quota message → LLM_QUOTA_EXCEEDED', () => {
    expect(classifyProviderError(apiErr(429, 'RESOURCE_EXHAUSTED: quota'))?.code).toBe('LLM_QUOTA_EXCEEDED');
  });

  it('429 statusCode → LLM_RATE_LIMITED', () => {
    expect(classifyProviderError(apiErr(429))?.code).toBe('LLM_RATE_LIMITED');
  });

  it('401 statusCode → LLM_AUTH', () => {
    expect(classifyProviderError(apiErr(401))?.code).toBe('LLM_AUTH');
  });

  it('503 statusCode → LLM_UNAVAILABLE, upstreamStatus kept', () => {
    const r = classifyProviderError(apiErr(503));
    expect(r?.code).toBe('LLM_UNAVAILABLE');
    expect(r?.upstreamStatus).toBe(503);
  });

  it('RetryError wrapping a 429 → LLM_RATE_LIMITED', () => {
    expect(
      classifyProviderError({ name: 'AI_RetryError', message: 'Failed after 3 attempts', lastError: apiErr(429) })?.code,
    ).toBe('LLM_RATE_LIMITED');
  });

  it('error whose cause is a 402 → LLM_QUOTA_EXCEEDED', () => {
    expect(classifyProviderError({ message: 'wrapped', cause: apiErr(402) })?.code).toBe('LLM_QUOTA_EXCEEDED');
  });

  it('timeout DOMException is not a provider error', () => {
    expect(
      classifyProviderError(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    ).toBeNull();
  });
});
