import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter } from '@contextmesh/adapters';
import { ContextStore } from '@contextmesh/storage';
import { RequestSchema, type Options } from '@contextmesh/webview/protocol';
import { AntigravityFixture, CodexFixture } from '../../../tests/support/agent-fixtures.js';
import { ClaudeFixture, SESSION_A, SESSION_B } from '../../../tests/support/claude-fixture.js';
import { tempDir } from '../../../tests/support/temp-dir.js';
import { Backend, type Host } from '../src/backend.js';
import { offlineTeamHost } from './team-host.js';

const SESSION_C = 'cccccccc-0000-4000-8000-000000000003';
const claude = (nativeSessionId: string) => ({ agentId: 'claude-code', nativeSessionId });

function setup() {
  const dir = tempDir();
  const app = join(dir, 'app');
  mkdirSync(app);
  const state = {
    folder: app as string | null,
    answer: true,
    questions: [] as string[],
    changes: 0,
    options: { autoSync: true, storeToolOutput: false, retentionDays: 0 } as Options,
  };
  const host: Host = {
    folder: () => state.folder,
    folderCount: () => 1,
    options: () => state.options,
    configure: (options) => {
      Object.assign(state.options, options);
      return Promise.resolve();
    },
    selectFolder: () => Promise.resolve(),
    openConversation: () => undefined,
    confirm: (message, detail) => {
      state.questions.push(`${message}\n${detail}`);
      return Promise.resolve(state.answer);
    },
    serverCommand: (folder) => ({
      command: 'ide',
      args: ['server', folder],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }),
    changed: () => {
      state.changes += 1;
    },
    team: offlineTeamHost(),
  };
  const store = new ContextStore(':memory:');
  onTestFinished(() => {
    store.close();
  });
  const none = () => Promise.resolve(null);
  const backend = new Backend(
    store,
    ':memory:',
    [
      new ClaudeCodeAdapter({ configDir: join(dir, 'claude'), readVersion: none }),
      new CodexAdapter({ homeDir: join(dir, 'codex'), readVersion: none }),
      new AntigravityAdapter({ geminiDir: join(dir, 'gemini') }),
    ],
    host,
  );
  const session = (id = SESSION_A) => new ClaudeFixture(join(dir, 'claude'), app, id);
  return { dir, app, state, store, backend, session };
}

describe('Backend', { timeout: 30_000 }, () => {
  it('works without an open folder', async () => {
    const { backend, state } = setup();
    state.folder = null;
    expect(await backend.handle({ method: 'overview' })).toBeNull();
    await expect(backend.handle({ method: 'timeline' })).rejects.toThrow('Open a folder first.');
  });

  it('imports only after confirmation, then offers and follows the session', async () => {
    const { backend, state, session } = setup();
    const fixture = session().user('Fix DB_PASSWORD=hunter2hunter2');
    const request = { method: 'import', sessions: [claude(SESSION_A)] } as const;
    state.answer = false;
    expect(await backend.handle(request)).toBeNull();
    expect(await backend.handle({ method: 'timeline' })).toEqual([]);

    state.answer = true;
    expect(await backend.handle(request)).toEqual({
      imported: 1,
      messages: 1,
      redactions: 1,
      errors: [],
    });
    expect(state.questions[1]).toContain('provider');
    expect(await backend.handle({ method: 'available' })).toEqual([]);

    fixture.assistant('Done');
    const before = state.changes;
    await Promise.all([backend.sync(), backend.sync()]);
    expect(state.changes).toBe(before + 1);
    expect(await backend.handle({ method: 'timeline' })).toMatchObject([
      { kind: 'session', session: { messages: 2, lastAssistantMessage: 'Done' } },
    ]);
  });

  it('refuses sessions it did not offer', async () => {
    const { dir, backend, state } = setup();
    new ClaudeFixture(join(dir, 'claude'), join(dir, 'secret'), SESSION_B).user('private');
    await expect(
      backend.handle({ method: 'import', sessions: [claude(SESSION_B)] }),
    ).rejects.toThrow(/no longer available/);
    expect(state.questions).toEqual([]);
  });

  it('locates Antigravity conversations by the files they used', async () => {
    const { dir, app, backend } = setup();
    const conversation = (id: string, cwd: string) =>
      new AntigravityFixture(join(dir, 'gemini'), id)
        .user('x')
        .step('PLANNER_RESPONSE', { tool_calls: [{ name: 'run', args: { Cwd: cwd } }] });
    conversation(SESSION_A, join(app, 'src'));
    conversation(SESSION_B, join(dir, 'elsewhere'));
    expect(await backend.handle({ method: 'available' })).toHaveLength(2);
    expect(await backend.handle({ method: 'locate' })).toEqual([SESSION_A]);
  });

  it('shows handoffs and sessions in one timeline, newest first', async () => {
    const { dir, app, backend, store } = setup();
    new CodexFixture(join(dir, 'codex'), app, SESSION_C).user('Old work');
    await backend.handle({
      method: 'import',
      sessions: [{ agentId: 'codex', nativeSessionId: SESSION_C }],
    });
    const overview = await backend.handle({ method: 'overview' });
    store.saveMemory({
      schemaVersion: 1,
      id: 'h',
      projectId: overview?.project.id ?? '',
      kind: 'handoff',
      title: 'H',
      body: '',
      createdBy: 'codex-mcp-client',
      createdAt: '2027-01-01T00:00:00.000Z',
      ownership: { ownerId: 'local', visibility: 'private' },
    });
    const timeline = await backend.handle({ method: 'timeline' });
    expect(timeline.map((entry) => entry.kind)).toEqual(['handoff', 'session']);
  });

  it('combines data from before the folder became a repository, and nothing else', async () => {
    const { app, backend, session } = setup();
    session().user('early work');
    await backend.handle({ method: 'import', sessions: [claude(SESSION_A)] });
    await backend.handle({ method: 'saveMemory', kind: 'fact', title: 'T', body: 'B' });
    await backend.handle({ method: 'rename', name: 'Renamed' });
    expect((await backend.handle({ method: 'overview' }))?.project.name).toBe('Renamed');

    execFileSync('git', ['init', '-q'], { cwd: app });
    await backend.handle({ method: 'selectFolder' }); // Forgets the cached project.
    const overview = await backend.handle({ method: 'overview' });
    expect(overview).toMatchObject({ sessions: 0, mergeable: [{ sessions: 1, memories: 1 }] });
    await expect(backend.handle({ method: 'merge', projectId: 'other' })).rejects.toThrow();
    const projectId = overview?.mergeable[0]?.id ?? '';
    await backend.handle({ method: 'merge', projectId });
    expect(await backend.handle({ method: 'overview' })).toMatchObject({
      sessions: 1,
      memories: 1,
      mergeable: [],
    });
  });

  it('changes configuration and deletes data only after confirmation', async () => {
    const { app, state, backend, session } = setup();
    session().user('x');
    await backend.handle({ method: 'import', sessions: [claude(SESSION_A)] });
    state.answer = false;
    await backend.handle({ method: 'connect', agentId: 'claude-code' });
    await backend.handle({ method: 'deleteProject' });
    expect(existsSync(join(app, '.mcp.json'))).toBe(false);
    expect((await backend.handle({ method: 'overview' }))?.sessions).toBe(1);

    state.answer = true;
    await backend.handle({ method: 'connect', agentId: 'claude-code' });
    const overview = await backend.handle({ method: 'overview' });
    expect(overview?.agents[0]?.connection).toBe('connected');
    await backend.handle({ method: 'deleteProject' });
    expect((await backend.handle({ method: 'overview' }))?.sessions).toBe(0);
  });

  it('applies retention only when it is set', async () => {
    const { state, backend, session } = setup();
    session().user('from January 2026');
    await backend.handle({ method: 'import', sessions: [claude(SESSION_A)] });
    expect(backend.prune()).toBe(0);
    state.options = { ...state.options, retentionDays: 1 };
    expect(backend.prune()).toBe(1);
  });

  it('asks before the view may delete or record more', async () => {
    const { state, backend, session } = setup();
    session().user('from January 2026');
    await backend.handle({ method: 'import', sessions: [claude(SESSION_A)] });
    const configure = (options: Partial<Options>) =>
      backend.handle({ method: 'configure', options });
    state.answer = false;
    state.questions = [];
    await configure({ retentionDays: 30 });
    await configure({ storeToolOutput: true });
    expect(state.options).toEqual({ autoSync: true, storeToolOutput: false, retentionDays: 0 });
    expect(state.questions[0]).toContain('1 conversation is older');
    state.answer = true;
    await configure({ retentionDays: 30 });
    state.answer = false;
    await configure({ retentionDays: 7 });
    expect(state.options.retentionDays).toBe(30);
    // Keeping more needs no question.
    await configure({ retentionDays: 0, autoSync: false });
    expect(state.options).toMatchObject({ retentionDays: 0, autoSync: false });
  });
});

describe('RequestSchema', () => {
  it('rejects unknown methods and malformed input from the webview', () => {
    for (const request of [
      { method: 'eval' },
      { method: 'import', sessions: [] },
      { method: 'configure', options: { retentionDays: -1 } },
      { method: 'conversation', sessionId: 'x', offset: 1.5 },
    ]) {
      expect(RequestSchema.safeParse(request).success).toBe(false);
    }
  });
});
