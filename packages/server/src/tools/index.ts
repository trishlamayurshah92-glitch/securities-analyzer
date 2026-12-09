import { newsTools } from './news.js';
import { fundamentalsTools } from './fundamentals.js';
import { historyTools } from './history.js';
import type { AnyAppTool } from './types.js';

export { newsTools, fundamentalsTools, historyTools };
export { registerAppTools } from './mcp.js';
export { defineTool, type AppTool, type AnyAppTool, type ToolContext } from './types.js';

/** Every tool the agents can use, in the same order the MCP servers list them. */
export const allTools: AnyAppTool[] = [...newsTools, ...fundamentalsTools, ...historyTools];
