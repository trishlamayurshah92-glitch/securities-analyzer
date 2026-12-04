import { describe, it, expect, vi } from 'vitest';
import { createSubmitStockAnalysisTool } from '../src/agent/tool-schemas.js';
import { logger } from '../src/lib/logger.js';

const execOpts = { toolCallId: 't1', messages: [] } as any;

const validPayload = {
  schemaVersion: 1,
  symbol: 'aapl',
  companyName: 'Apple Inc.',
  sentiment: 'Bullish',
  price: 182.5,
  peRatio: 28.1,
  marketCap: 2.8e12,
  beta: 1.29,
  week52High: 199.62,
  week52Low: 124.17,
  dividendYield: 0.0055,
  eps: 6.42,
  analystConsensus: 'Buy',
  analystPriceTarget: 210.0,
  bullCase: ['Strong ecosystem', 'Services growth'],
  bearCase: ['High valuation', 'China risk'],
  risks: ['Macro slowdown', 'Regulatory pressure'],
  catalysts: ['iPhone cycle', 'AI features'],
  valuation: 'Fair value',
  conclusion: 'Hold',
  completenessScore: 0.9,
  dataConfidence: 'high',
  missingFields: [],
};

describe('createSubmitStockAnalysisTool', () => {
  it('valid payload → onCapture with upper-cased symbol and parsed payload, returns {"status":"ok"}', async () => {
    const onCapture = vi.fn();
    const submit = createSubmitStockAnalysisTool(onCapture);
    await expect(submit.execute!(validPayload, execOpts)).resolves.toBe('{"status":"ok"}');
    expect(onCapture).toHaveBeenCalledWith('AAPL', expect.objectContaining({ symbol: 'aapl', price: 182.5 }));
  });

  it('invalid payload → onCapture with null, still returns {"status":"ok"}', async () => {
    const onCapture = vi.fn();
    const submit = createSubmitStockAnalysisTool(onCapture);
    await expect(submit.execute!({ symbol: 'AAPL', schemaVersion: 99 }, execOpts)).resolves.toBe('{"status":"ok"}');
    expect(onCapture).toHaveBeenCalledWith('AAPL', null);
  });

  it('keeps the description and a JSON schema derived from the zod schema', () => {
    const submit = createSubmitStockAnalysisTool(() => {});
    expect(submit.description).toContain('Submit structured analysis data for one stock.');
    const schema = (submit.inputSchema as { jsonSchema: { properties: Record<string, unknown> } }).jsonSchema;
    expect(Object.keys(schema.properties)).toContain('completenessScore');
  });

  it('logs structured_analysis_captured for a valid payload', async () => {
    const info = vi.spyOn(logger, 'info');
    await createSubmitStockAnalysisTool(() => {}).execute!(validPayload, execOpts);
    expect(info).toHaveBeenCalledWith('structured_analysis_captured', { symbol: 'aapl' });
    info.mockRestore();
  });

  it('logs structured_analysis_invalid with the validation issues', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await createSubmitStockAnalysisTool(() => {}).execute!({ symbol: 'AAPL', schemaVersion: 99 }, execOpts);
    expect(warn).toHaveBeenCalledWith(
      'structured_analysis_invalid',
      expect.objectContaining({ symbol: 'AAPL', issues: expect.any(Array) }),
    );
    warn.mockRestore();
  });
});
