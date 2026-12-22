import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalPath, isWithin, pathKey } from '@contextmesh/core';
import type { ConnectionState } from '@contextmesh/webview/protocol';

/** How an assistant should start the MCP server. */
export interface ServerCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

const NAME = 'contextmesh';
const BEGIN = '# >>> contextmesh (managed by the ContextMesh extension)';
const END = '# <<< contextmesh';

/** Project-level MCP configuration files, as documented by each vendor. */
const FILES: Readonly<Record<string, { path: string; format: 'json' | 'toml' }>> = {
  'claude-code': { path: '.mcp.json', format: 'json' },
  codex: { path: '.codex/config.toml', format: 'toml' },
  antigravity: { path: '.agents/mcp_config.json', format: 'json' },
};

export class ConnectionError extends Error {
  override readonly name = 'ConnectionError';
}

export function configFileFor(agentId: string): string {
  return fileOf(agentId).path;
}

export async function connectionState(
  folder: string,
  agentId: string,
  server: ServerCommand,
): Promise<ConnectionState> {
  const { path, format } = fileOf(agentId);
  const content = await read(join(folder, path));
  if (format === 'toml') {
    const block = managedBlock(content);
    if (block !== null) return block === renderToml(server) ? 'connected' : 'outdated';
    return mentionsServer(content) ? 'foreign' : 'none';
  }
  let entry: unknown;
  try {
    entry = servers(parseObject(content))[NAME];
  } catch {
    return 'unreadable';
  }
  if (entry === undefined) return 'none';
  if (JSON.stringify(entry) === JSON.stringify(server)) return 'connected';
  return isOurs(entry) ? 'outdated' : 'foreign';
}

/** Adds or refreshes our entry, leaving everything else in the file as it is. */
export async function connect(
  folder: string,
  agentId: string,
  server: ServerCommand,
): Promise<void> {
  const state = await connectionState(folder, agentId, server);
  const { path, format } = fileOf(agentId);
  if (state === 'connected') return;
  if (state === 'foreign') {
    throw new ConnectionError(`${path} already has a "${NAME}" server that was added by hand.`);
  }
  await edit(folder, path, (content) => {
    if (format === 'toml') {
      const rest = withoutBlock(content);
      return `${rest}${rest === '' || rest.endsWith('\n') ? '' : '\n'}${renderToml(server)}\n`;
    }
    const root = parseObject(content);
    return stringify({ ...root, mcpServers: { ...servers(root), [NAME]: server } }, content);
  });
}

export async function disconnect(folder: string, agentId: string): Promise<void> {
  const { path, format } = fileOf(agentId);
  await edit(folder, path, (content) => {
    if (format === 'toml') return withoutBlock(content);
    const root = parseObject(content);
    const { [NAME]: entry, ...others } = servers(root);
    if (entry !== undefined && !isOurs(entry)) {
      throw new ConnectionError(`The "${NAME}" server in ${path} was added by hand.`);
    }
    return stringify({ ...root, mcpServers: others }, content);
  });
}

function fileOf(agentId: string) {
  const file = FILES[agentId];
  if (!file) throw new ConnectionError(`Unknown assistant ${agentId}`);
  return file;
}

async function read(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

/** On Windows, a virus scanner can hold a file for a moment after it was written. */
async function replace(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : null;
      const held = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (process.platform !== 'win32' || !held || attempt === 10) throw error;
      await new Promise((done) => setTimeout(done, attempt * 20));
    }
  }
}

/** Writes through a temporary file, so a crash cannot leave a half-written configuration. */
async function edit(
  folder: string,
  file: string,
  change: (content: string) => string,
): Promise<void> {
  const path = join(folder, file);
  // A repository can contain links, for example to the user's own configuration folder.
  const inside = [dirname(path), path].every((p) =>
    isWithin(pathKey(canonicalPath(p)), pathKey(canonicalPath(folder))),
  );
  if (!inside) {
    throw new ConnectionError(
      `${file} is a link to a place outside this folder, so it was not changed.`,
    );
  }
  const before = await read(path);
  const after = change(before);
  if (after === before) return;
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, after);
    await replace(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObject(content: string): Record<string, unknown> {
  if (content.trim() === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    value = null;
  }
  if (!isObject(value)) {
    throw new ConnectionError('The configuration file is not valid JSON, so it was not changed.');
  }
  return value;
}

function servers(root: Record<string, unknown>): Record<string, unknown> {
  const value = root['mcpServers'];
  if (value === undefined) return {};
  if (!isObject(value)) {
    throw new ConnectionError('"mcpServers" has an unexpected form, so the file was not changed.');
  }
  return value;
}

/** Entries we wrote run an IDE binary as Node.js; one added by hand would not. */
function isOurs(entry: unknown): boolean {
  return isObject(entry) && isObject(entry['env']) && 'ELECTRON_RUN_AS_NODE' in entry['env'];
}

function stringify(value: unknown, original: string): string {
  const indent = /^([ \t]+)"/m.exec(original)?.[1] ?? '  ';
  return `${JSON.stringify(value, null, indent)}\n`;
}

function renderToml(server: ServerCommand): string {
  // JSON strings are valid TOML basic strings.
  const env = Object.entries(server.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
  return [
    BEGIN,
    `[mcp_servers.${NAME}]`,
    `command = ${JSON.stringify(server.command)}`,
    `args = [${server.args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
    `env = { ${env.join(', ')} }`,
    END,
  ].join('\n');
}

function blockRange(content: string): readonly [number, number] | null {
  const start = content.indexOf(BEGIN);
  const end = content.indexOf(END, start);
  return start === -1 || end === -1 ? null : [start, end + END.length];
}

function managedBlock(content: string): string | null {
  const range = blockRange(content);
  return range && content.slice(...range).replaceAll('\r\n', '\n');
}

function withoutBlock(content: string): string {
  const range = blockRange(content);
  if (!range) return content;
  return content.slice(0, range[0]) + content.slice(range[1]).replace(/^\r?\n/, '');
}

function mentionsServer(toml: string): boolean {
  return /^\s*\[\s*mcp_servers\s*\.\s*["']?contextmesh["']?\s*[\].]/m.test(toml);
}
