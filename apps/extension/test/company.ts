import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { ClaudeCodeAdapter } from '@contextmesh/adapters';
import { ProjectResolver } from '@contextmesh/core';
import { ProjectMemory } from '@contextmesh/memory';
import { Redactor } from '@contextmesh/security';
import { ContextStore } from '@contextmesh/storage';
import { ClaudeFixture, SESSION_A } from '../../../tests/support/claude-fixture.js';
import type { FakeSupabase } from '../../../tests/support/fake-supabase.js';
import { tempDir } from '../../../tests/support/temp-dir.js';
import { Backend } from '../src/backend.js';
import { teamHost } from './team-host.js';

export const SERVER = { url: 'https://team.example', key: 'sb_publishable_test' };

/** People at their own computers, who work together through `server`. */
export function company(server: FakeSupabase) {
  /** One person at their own computer: own folder, own database, own IDE. */
  async function developer(name: string, { signIn = true } = {}) {
    const dir = tempDir();
    const app = join(dir, 'billing');
    mkdirSync(app);
    const { host: team, state: ide } = teamHost(server.fetch, signIn ? SERVER : null);
    const state = { answer: true, questions: [] as string[] };
    const store = new ContextStore(':memory:');
    onTestFinished(() => {
      store.close();
    });
    const backend = new Backend(
      store,
      ':memory:',
      [
        new ClaudeCodeAdapter({
          configDir: join(dir, 'claude'),
          readVersion: () => Promise.resolve(null),
        }),
      ],
      {
        folder: () => app,
        folderCount: () => 1,
        options: () => ({ autoSync: true, storeToolOutput: true, retentionDays: 0 }),
        configure: () => Promise.resolve(),
        selectFolder: () => Promise.resolve(),
        openConversation: () => undefined,
        confirm: (message, detail) => {
          state.questions.push(`${message}\n${detail}`);
          return Promise.resolve(state.answer);
        },
        serverCommand: () => ({ command: 'ide', args: [], env: { ELECTRON_RUN_AS_NODE: '1' } }),
        changed: () => undefined,
        team,
      },
    );
    const id = await server.addUser(name);
    const login = async (as = id) => {
      await backend.handle({ method: 'teamSignIn' });
      await backend.team.finishSignIn(as);
    };
    if (signIn) await login();

    const transcript = new ClaudeFixture(join(dir, 'claude'), app, SESSION_A);
    const importSession = async () => {
      await backend.handle({
        method: 'import',
        sessions: [{ agentId: 'claude-code', nativeSessionId: SESSION_A }],
      });
      const [entry] = await backend.handle({ method: 'timeline' });
      if (entry?.kind !== 'session') throw new Error('expected a session');
      return entry.session.sessionId;
    };
    const status = () => backend.handle({ method: 'team' });
    /** What this person's assistants see through the MCP server. */
    const memory = async () => {
      const { project } = await new ProjectResolver(store).resolve(app);
      return new ProjectMemory(store, new Redactor(), project);
    };
    return {
      id,
      app,
      ide,
      state,
      store,
      backend,
      transcript,
      importSession,
      status,
      memory,
      login,
    };
  }

  async function connectTeam(owner: Developer, ...others: Developer[]) {
    await owner.backend.handle({ method: 'teamCreateWorkspace', name: 'Payments' });
    const workspaceId = (await owner.status()).workspaces[0]?.id ?? '';
    await owner.backend.handle({ method: 'teamLink', workspaceId, projectId: null });
    const projectId = (await owner.status()).link?.projectId ?? '';
    for (const other of others) {
      await owner.backend.handle({ method: 'teamInvite', workspaceId, role: 'member' });
      await other.backend.handle({ method: 'teamJoin', link: owner.ide.clipboard });
      await other.backend.handle({ method: 'teamLink', workspaceId, projectId });
    }
    await owner.backend.team.sync();
    return { workspaceId, projectId };
  }

  const uploaded = async () =>
    JSON.stringify([
      await server.admin('select * from shared_sessions'),
      await server.admin('select * from shared_messages'),
      await server.admin('select * from shared_memories'),
      await server.admin('select * from activity'),
    ]);

  return { developer, connectTeam, uploaded };
}

export type Developer = Awaited<ReturnType<ReturnType<typeof company>['developer']>>;
