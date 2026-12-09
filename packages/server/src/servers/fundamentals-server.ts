import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fundamentalsTools } from '../tools/fundamentals.js';
import { registerAppTools } from '../tools/mcp.js';

// Thin MCP wrapper for outside MCP clients; the tool code lives in tools/fundamentals.ts.
const server = new McpServer({ name: 'fundamentals', version: '1.0.0' });
registerAppTools(server, fundamentalsTools, { userId: '' });

const transport = new StdioServerTransport();
await server.connect(transport);
