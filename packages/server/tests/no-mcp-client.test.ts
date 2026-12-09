import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { fileURLToPath } from 'url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('tools run in-process', () => {
  it('only the MCP servers (for outside clients) use the MCP SDK', () => {
    const allowed = (file: string) => file.startsWith(`servers${sep}`) || file === join('tools', 'mcp.ts');
    const offenders = sourceFiles(SRC)
      .map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }))
      .filter(({ file, text }) => !allowed(file) && text.includes('@modelcontextprotocol/sdk'))
      .map(({ file }) => file);

    expect(offenders).toEqual([]);
  });
});
