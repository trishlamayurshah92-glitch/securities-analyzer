import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AnyAppTool, ToolContext } from './types.js';

/**
 * Registers AppTools on an MCP server. The tool's result is returned as JSON text,
 * exactly as the servers returned it before the tools moved in-process.
 */
export function registerAppTools(server: McpServer, tools: AnyAppTool[], ctx: ToolContext): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema.shape },
      async (input: Record<string, unknown>) => {
        const output = await tool.execute(input, ctx);
        return { content: [{ type: 'text' as const, text: JSON.stringify(output) }] };
      },
    );
  }
}
