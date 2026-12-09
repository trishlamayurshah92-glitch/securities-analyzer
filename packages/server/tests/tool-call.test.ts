import { describe, it, expect, vi } from 'vitest';
import { callWithTimeout } from '../src/lib/tool-call.js';
import { ToolTimeoutError } from '../src/lib/errors.js';

const networkError = () => new Error('TypeError: fetch failed');

describe('callWithTimeout', () => {
  it('returns the result', async () => {
    await expect(callWithTimeout('t', async () => 'ok', 1000)).resolves.toBe('ok');
  });

  it('times out with ToolTimeoutError', async () => {
    const run = callWithTimeout('slow_tool', () => new Promise(() => {}), 30);
    await expect(run).rejects.toBeInstanceOf(ToolTimeoutError);
    await expect(run).rejects.toThrow('Tool "slow_tool" timed out after 30ms');
  });

  it('retries once on a network error and succeeds', async () => {
    const fn = vi.fn().mockRejectedValueOnce(networkError()).mockResolvedValueOnce('ok');
    await expect(callWithTimeout('t', fn, 5000)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries on ECONNRESET too, but only once', async () => {
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const fn = vi.fn().mockRejectedValue(reset);
    await expect(callWithTimeout('t', fn, 5000)).rejects.toBe(reset);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not retry other errors', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(callWithTimeout('t', fn, 5000)).rejects.toThrow('boom');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('the retry does not get a fresh time limit', async () => {
    // First try fails with a network error, the retry hangs. One shared 1000ms budget ends at ~1000ms;
    // a fresh budget for the retry (which starts after the 500ms back-off) would end at ~1500ms.
    const fn = vi.fn().mockRejectedValueOnce(networkError()).mockReturnValueOnce(new Promise(() => {}));
    const t0 = Date.now();
    await expect(callWithTimeout('t', fn, 1000)).rejects.toBeInstanceOf(ToolTimeoutError);
    expect(Date.now() - t0).toBeLessThan(1300);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
