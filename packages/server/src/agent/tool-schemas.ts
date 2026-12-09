import { tool, jsonSchema, type JSONSchema7 } from 'ai';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { StructuredStockAnalysisV1Schema, type StructuredStockAnalysisV1 } from '@stockwatch/shared';
import { logger } from '../lib/logger.js';

const SUBMIT_STOCK_ANALYSIS_DESCRIPTION =
  'Submit structured analysis data for one stock. ' +
  'Call this BEFORE writing the markdown narrative for that stock. ' +
  'Use null for any field the data sources could not provide.';

const SUBMIT_STOCK_ANALYSIS_JSON_SCHEMA = zodToJsonSchema(StructuredStockAnalysisV1Schema, {
  $refStrategy: 'none',
  target: 'jsonSchema7',
}) as JSONSchema7;

/**
 * The `submit_stock_analysis` tool. The schema is shown to the model but not enforced by the
 * AI SDK: the payload is validated here so an invalid one is recorded as `null` and the model
 * still gets `{"status":"ok"}`, as before.
 */
export function createSubmitStockAnalysisTool(
  onCapture: (symbol: string, payload: StructuredStockAnalysisV1 | null) => void,
) {
  return tool({
    description: SUBMIT_STOCK_ANALYSIS_DESCRIPTION,
    inputSchema: jsonSchema<Record<string, unknown>>(SUBMIT_STOCK_ANALYSIS_JSON_SCHEMA),
    execute: async (input) => {
      const parsed = StructuredStockAnalysisV1Schema.safeParse(input);
      if (parsed.success) {
        onCapture(parsed.data.symbol.toUpperCase(), parsed.data);
        logger.info('structured_analysis_captured', { symbol: parsed.data.symbol });
      } else {
        logger.warn('structured_analysis_invalid', { symbol: input?.symbol, issues: parsed.error.issues });
        onCapture(String(input?.symbol ?? '').toUpperCase(), null);
      }
      return '{"status":"ok"}';
    },
  });
}
