import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { defineTool, type ToolContext } from '../src/tools/types.js';
import { registerAppTools } from '../src/tools/mcp.js';

const execute = vi.fn(async (input: { symbol: string; days: number }, _ctx: ToolContext) => {
  if (input.symbol === 'FAIL') throw new Error('db down');
  return { symbol: input.symbol, days: input.days, items: [1, 2] };
});

const fakeTool = defineTool({
  name: 'fake_tool',
  description: 'A fake tool.',
  inputSchema: z.object({
    symbol: z.string().describe('Ticker'),
    days: z.number().default(7).describe('Days back'),
  }),
  outputSchema: z.object({ symbol: z.string(), days: z.number(), items: z.array(z.number()) }),
  execute,
});

async function connect(ctx: ToolContext) {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  registerAppTools(server, [fakeTool], ctx);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'c', version: '1' });
  await client.connect(clientSide);
  return client;
}

describe('registerAppTools', () => {
  it('advertises name, description and the input schema with defaults', async () => {
    const client = await connect({ userId: 'u1' });
    const [listed] = (await client.listTools()).tools;
    expect(listed.name).toBe('fake_tool');
    expect(listed.description).toBe('A fake tool.');
    expect(listed.inputSchema.properties).toEqual({
      symbol: { type: 'string', description: 'Ticker' },
      days: { type: 'number', default: 7, description: 'Days back' },
    });
    expect(listed.inputSchema.required).toEqual(['symbol']);
  });

  it('returns JSON.stringify(output) as text, with defaults applied and ctx passed', async () => {
    const client = await connect({ userId: 'u1' });
    const result = await client.callTool({ name: 'fake_tool', arguments: { symbol: 'AAPL' } });
    expect(result.content).toEqual([{ type: 'text', text: '{"symbol":"AAPL","days":7,"items":[1,2]}' }]);
    expect(result.isError).toBeFalsy();
    expect(execute).toHaveBeenLastCalledWith({ symbol: 'AAPL', days: 7 }, { userId: 'u1' });
  });

  it('reports a thrown error as an isError result with the message', async () => {
    const client = await connect({ userId: '' });
    const result = await client.callTool({ name: 'fake_tool', arguments: { symbol: 'FAIL' } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'db down' }]);
  });
});
