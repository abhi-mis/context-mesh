import { execFile, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ClaudeFixture, SESSION_A, SESSION_B } from '../support/claude-fixture.js';
import { tempDir } from '../support/temp-dir.js';

const CLI = resolve(import.meta.dirname, '../../apps/cli/dist/main.js');
/** Allows running against another runtime, such as an IDE's embedded Node.js. */
const NODE = process.env['CONTEXTMESH_E2E_NODE'] ?? process.execPath;

function setup() {
  const dir = tempDir();
  const configDir = join(dir, 'claude');
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_NO_WARNINGS: '1',
    // Keeps every adapter away from the developer's real data.
    HOME: dir,
    USERPROFILE: dir,
    CODEX_HOME: join(dir, '.codex'),
    CLAUDE_CONFIG_DIR: configDir,
    CONTEXTMESH_HOME: join(dir, 'home'),
  };
  const cli = async (...args: string[]) =>
    (await promisify(execFile)(NODE, [CLI, ...args], { env })).stdout;
  const json = async <T>(...args: string[]) => JSON.parse(await cli(...args, '--json')) as T;
  const hook = (payload: string) =>
    new Promise<{ code: number | null; stderr: string }>((done) => {
      const child = spawn(NODE, [CLI, 'hook', 'claude-code'], { env });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      child.on('close', (code) => {
        done({ code, stderr });
      });
      child.stdin.end(payload);
    });
  const project = (name: string, id: string) => {
    const cwd = join(dir, name);
    mkdirSync(cwd);
    return new ClaudeFixture(configDir, cwd, id);
  };
  return { dir, cli, json, hook, project };
}

describe('CLI', () => {
  it('discovers, imports, searches, syncs and deletes', async () => {
    const { cli, json, project } = setup();
    const a = project('a', SESSION_A).user('Investigate ticket EL-343').assistant('Found it');
    project('b', SESSION_B).user('EL-343 in another project');

    const found = await json<{ nativeSessionId: string }[]>('discover', '--path', a.cwd);
    expect(found.map((s) => s.nativeSessionId)).toEqual([SESSION_A]);
    await expect(cli('import', SESSION_B, '--path', a.cwd)).rejects.toThrow(/No session/);

    await cli('import', SESSION_A, '--path', a.cwd);
    a.user('Also check EL-343 on staging');
    expect(await json('sync')).toMatchObject([{ inserted: 1, duplicates: 0 }]);
    expect(await json('search', 'EL-343', '--path', a.cwd)).toHaveLength(2);
    expect(await json('stats')).toMatchObject([{ projects: 1, sessions: 1, events: 3 }]);

    expect(await cli('prune', '--older-than-days', '1', '--dry-run')).toContain('would delete');
    await cli('delete-session', SESSION_A);
    expect(await json('sessions')).toEqual([]);
    expect(await json('sync')).toEqual([]);
  });

  it('continues only imported sessions from a hook, and never blocks the agent', async () => {
    const { cli, json, hook, project } = setup();
    const a = project('a', SESSION_A).user('one');
    const payload = JSON.stringify({ session_id: SESSION_A, transcript_path: a.file });
    expect((await hook(payload)).code).toBe(0);
    expect(await json('sessions')).toEqual([]);

    await cli('import', SESSION_A, '--path', a.cwd);
    a.user('two');
    expect((await hook(payload)).code).toBe(0);
    expect(await json('stats')).toMatchObject([{ events: 2 }]);

    const bad = await hook('{"private words');
    expect(bad.code).toBe(1);
    expect(bad.stderr).not.toContain('private words');
  });

  it('is safe when several processes create the database and import at once', async () => {
    const { cli, json, project } = setup();
    const a = project('a', SESSION_A).users(1500);
    await Promise.all(Array.from({ length: 4 }, () => cli('import', SESSION_A, '--path', a.cwd)));
    expect(await json('stats')).toMatchObject([{ events: 1500, inserted: 1500 }]);
  });
});
