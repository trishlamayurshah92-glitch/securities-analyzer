import { ToolTimeoutError } from './errors.js';

function isNetworkError(e: unknown): boolean {
  const err = e as { code?: string; message?: string };
  return err?.code === 'ECONNRESET' || (err?.message ?? '').includes('fetch failed');
}

async function withRetry<T>(fn: () => Promise<T>, retries = 1, delayMs = 500): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (retries > 0 && isNetworkError(e)) {
      await new Promise((r) => setTimeout(r, delayMs));
      return withRetry(fn, retries - 1, delayMs);
    }
    throw e;
  }
}

/**
 * Runs one tool call with a time limit and a single retry on network errors.
 * The limit covers the whole call, the retry included (one budget, not one per attempt).
 */
export async function callWithTimeout<T>(name: string, fn: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolTimeoutError(`Tool "${name}" timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await withRetry(() => Promise.race([fn(), timeout]));
  } finally {
    clearTimeout(timer);
  }
}
