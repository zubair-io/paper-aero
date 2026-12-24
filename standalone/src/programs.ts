import { readFileSync } from 'node:fs';
import type { ProgramOptions } from '../../core/src/index.ts';

/** Reads the kind of file other apps keep their MCP servers in: {"mcpServers": {"Notes": {"command": "…", "args": ["…"], "env": {}}}}. */
export function programsIn(path: string): ProgramOptions[] {
  const wrong = (why: string) => new Error(`PROGRAMS: ${path} ${why}`);
  const read = (): unknown => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw wrong(`can’t be read. ${error instanceof Error ? error.message : ''}`);
    }
  };
  const listed = fields(fields(read())?.['mcpServers']);
  if (!listed) throw wrong('has no "mcpServers" in it.');
  return Object.entries(listed).map(([name, value]) => {
    const { command, args = [], env = {}, about } = fields(value) ?? {};
    const told = fields(env);
    const isRight = typeof command === 'string' && command && Array.isArray(args) && args.every((each) => typeof each === 'string') && told && Object.values(told).every((each) => typeof each === 'string');
    if (!isRight) throw wrong(`says something about ${name} that can’t be used. It needs a "command", and may have "args" (a list of texts), "env" (names with texts) and "about".`);
    return { name, command, args: args as string[], env: told as Record<string, string>, ...(typeof about === 'string' ? { about } : {}) };
  });
}

function fields(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
