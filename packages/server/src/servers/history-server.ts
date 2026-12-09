import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { historyTools } from '../tools/history.js';
import { registerAppTools } from '../tools/mcp.js';

// Thin MCP wrapper for outside MCP clients; the tool code lives in tools/history.ts.
const server = new McpServer({ name: 'history', version: '1.0.0' });
registerAppTools(server, historyTools, { userId: process.env.ANALYSIS_USER_ID ?? '' });

const transport = new StdioServerTransport();
await server.connect(transport);
