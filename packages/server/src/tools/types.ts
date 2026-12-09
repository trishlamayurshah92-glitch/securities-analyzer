import type { z } from 'zod';

/** Per-call context. `userId` scopes the history tools to one user's analyses. */
export interface ToolContext {
  userId: string;
}

/**
 * A tool the app runs in-process. The same definition is exposed to the LLM
 * (llm/tools.ts) and, for outside MCP clients, by the MCP servers (tools/mcp.ts).
 */
export interface AppTool<Shape extends z.ZodRawShape = z.ZodRawShape, Output = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodObject<Shape>;
  /** Describes what execute returns. Used for types, tests and code mode; not enforced at runtime. */
  outputSchema: z.ZodType<Output>;
  execute(input: z.output<z.ZodObject<Shape>>, ctx: ToolContext): Promise<Output>;
}

/** Identity helper that infers a tool's input and output types from its schemas. */
export function defineTool<Shape extends z.ZodRawShape, Output>(tool: AppTool<Shape, Output>): AppTool<Shape, Output> {
  return tool;
}

// Tools of different shapes in one list.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAppTool = AppTool<any, any>;
