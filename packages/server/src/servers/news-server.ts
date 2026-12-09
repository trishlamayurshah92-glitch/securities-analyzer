import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { newsTools } from '../tools/news.js';
import { registerAppTools } from '../tools/mcp.js';

// Thin MCP wrapper for outside MCP clients; the tool code lives in tools/news.ts.
const server = new McpServer({ name: 'news', version: '1.0.0' });
registerAppTools(server, newsTools, { userId: '' });

const transport = new StdioServerTransport();
await server.connect(transport);
