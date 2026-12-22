import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../tests/support/temp-dir.js';
import { connect, connectionState, disconnect } from '../src/connections.js';

const server = {
  command: 'C:\\IDE\\Code.exe',
  args: ['C:\\x\\mcp-server.mjs', '--path', 'C:\\my "app"'],
  env: { ELECTRON_RUN_AS_NODE: '1' },
};
const updated = { ...server, command: 'D:\\Code.exe' };

function file(path: string, content?: string) {
  const folder = tempDir();
  const full = join(folder, path);
  if (content !== undefined) {
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { folder, full, text: () => readFileSync(full, 'utf8') };
}

it('does not write through a link that leads out of the folder', async () => {
  const outside = tempDir();
  writeFileSync(join(outside, 'config.toml'), 'model = "x"\n');
  const { folder } = file('.codex/config.toml');
  symlinkSync(outside, join(folder, '.codex'), 'junction');
  await expect(connect(folder, 'codex', server)).rejects.toThrow('outside this folder');
  expect(readFileSync(join(outside, 'config.toml'), 'utf8')).toBe('model = "x"\n');
});

describe('JSON configuration', () => {
  it('keeps other content and indentation, updates and removes only our entry', async () => {
    const original =
      '{\n    "other": 1,\n    "mcpServers": {\n        "db": {\n            "url": "x"\n        }\n    }\n}\n';
    const { folder, full, text } = file('.mcp.json', original);
    expect(await connectionState(folder, 'claude-code', server)).toBe('none');
    await connect(folder, 'claude-code', server);
    expect(JSON.parse(text())).toEqual({
      other: 1,
      mcpServers: { db: { url: 'x' }, contextmesh: server },
    });
    expect(await connectionState(folder, 'claude-code', server)).toBe('connected');
    expect(await connectionState(folder, 'claude-code', updated)).toBe('outdated');
    await connect(folder, 'claude-code', updated);
    expect(await connectionState(folder, 'claude-code', updated)).toBe('connected');
    await disconnect(folder, 'claude-code');
    expect(text()).toBe(original);
    expect(readdirSync(dirname(full)), 'no temporary files').toEqual(['.mcp.json']);
  });

  it.each(['{ "mcpServers": // comment', '[]', '{"mcpServers": []}'])(
    'does not touch a file it cannot understand: %s',
    async (content) => {
      const { folder, text } = file('.agents/mcp_config.json', content);
      expect(await connectionState(folder, 'antigravity', server)).toBe('unreadable');
      await expect(connect(folder, 'antigravity', server)).rejects.toThrow(/not changed/);
      expect(text()).toBe(content);
    },
  );

  it('accepts missing and empty files', async () => {
    const { folder } = file('.agents/mcp_config.json', '');
    await connect(folder, 'antigravity', server);
    await connect(folder, 'claude-code', server);
    expect(await connectionState(folder, 'antigravity', server)).toBe('connected');
    expect(await connectionState(folder, 'claude-code', server)).toBe('connected');
  });

  it('leaves an entry added by hand alone', async () => {
    const { folder, text } = file('.mcp.json', '{"mcpServers":{"contextmesh":{"command":"node"}}}');
    const before = text();
    expect(await connectionState(folder, 'claude-code', server)).toBe('foreign');
    await expect(connect(folder, 'claude-code', server)).rejects.toThrow(/by hand/);
    await expect(disconnect(folder, 'claude-code')).rejects.toThrow(/by hand/);
    expect(text()).toBe(before);
  });
});

describe('TOML configuration', () => {
  it('adds, updates and removes a marked block', async () => {
    const original = '# mine\nmodel = "x"\n\n[mcp_servers.db]\ncommand = "db"';
    const { folder, text } = file('.codex/config.toml', original);
    await connect(folder, 'codex', server);
    expect(text()).toContain(`${original}\n# >>> contextmesh`);
    expect(text()).toContain('command = "C:\\\\IDE\\\\Code.exe"');
    expect(text()).toContain('env = { ELECTRON_RUN_AS_NODE = "1" }');
    expect(await connectionState(folder, 'codex', updated)).toBe('outdated');
    await connect(folder, 'codex', updated);
    expect(text().match(/\[mcp_servers\.contextmesh\]/g)).toHaveLength(1);
    await disconnect(folder, 'codex');
    expect(text()).toBe(`${original}\n`);
  });

  it('leaves a table added by hand alone', async () => {
    const { folder } = file('.codex/config.toml', '[mcp_servers.contextmesh]\ncommand = "node"\n');
    expect(await connectionState(folder, 'codex', server)).toBe('foreign');
    await expect(connect(folder, 'codex', server)).rejects.toThrow(/by hand/);
  });
});
