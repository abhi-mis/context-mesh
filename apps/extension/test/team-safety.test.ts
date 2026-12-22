import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeSupabase } from '../../../tests/support/fake-supabase.js';
import { company } from './company.js';

let server: FakeSupabase;
let developer: ReturnType<typeof company>['developer'];
let connectTeam: ReturnType<typeof company>['connectTeam'];
let uploaded: ReturnType<typeof company>['uploaded'];
beforeAll(async () => {
  server = await FakeSupabase.start();
  ({ developer, connectTeam, uploaded } = company(server));
}, 60_000);
afterAll(() => server.close());

describe('Team, when things go wrong', { timeout: 60_000 }, () => {
  it('receives the rest when a teammate sends something unusable', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    const { workspaceId, projectId } = await connectTeam(ana, ben);
    await ana.backend.handle({ method: 'teamInvite', workspaceId, role: 'member' });
    // The same memory in two projects, which only the rules of the local copy forbid.
    const other = String(
      await server.rpc(ana.id, 'create_project', {
        p_workspace: workspaceId,
        p_name: 'web',
        p_remote_key: null,
      }),
    );
    const item = {
      id: 'k1',
      kind: 'fact',
      title: 'Twice',
      body: 'x',
      created_by: 'codex',
      created_at: '2026-01-01T00:00:00Z',
    };
    for (const p_project of [other, projectId]) {
      await server.rpc(ana.id, 'share_memory', {
        p_project,
        p_memory: item,
        p_workspace_wide: true,
      });
    }
    // Bad data from before a rule existed.
    await server.admin('alter table activity drop constraint activity_files_check');
    await server.admin(
      'insert into activity (project_id, user_id, agents, files) values ($1, $2, $3, $4)',
      [projectId, ana.id, ['codex'], [null]],
    );
    await ben.backend.team.sync();
    expect((await ben.status()).problem).toBeNull();
    expect((await ben.memory()).memories()).toMatchObject([{ title: 'Twice' }]);
    await server.admin('delete from activity');
    await server.admin(
      'alter table activity add constraint activity_files_check check (private.valid_texts(files, 200, 1000))',
    );
  });

  it('sends the other items when the server refuses one', async () => {
    const ana = await developer('ana');
    const { projectId } = await connectTeam(ana);
    const save = async (title: string) =>
      (await ana.memory()).save({ kind: 'fact', title, body: 'x', createdBy: 'codex' }).id;
    const [first, second] = [await save('Fact quokka'), await save('Fact numbat')];
    await ana.backend.handle({ method: 'shareMemory', id: first, scope: 'project' });
    // The owner of this project removes it as someone else would.
    await server.admin(
      'insert into private.removals (project_id, owner_id, kind, id) values ($1, $2, $3, $4)',
      [projectId, ana.id, 'memory', first],
    );
    await server.admin('delete from shared_memories where id = $1', [first]);
    ana.store.team.shareMemory(
      { projectId: (await ana.memory()).project.id, remoteId: projectId },
      second,
      'project',
    );
    await ana.backend.team.sync();
    expect((await ana.status()).problem).toContain('It is private again');
    expect(await uploaded()).toContain('numbat');
    const scopes = ana.store.team.memoryScopes((await ana.memory()).project.id);
    expect([...scopes.keys()]).toEqual([second]);
    await expect(
      ana.backend.handle({ method: 'shareMemory', id: first, scope: 'project' }),
    ).rejects.toThrow(/^Something you shared was removed/);
    await ana.backend.team.sync();
    expect((await ana.status()).problem).toBeNull();
  });

  it('keeps what an owner removed away when its author continues the conversation', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    await connectTeam(ana, ben);
    ben.transcript.user('Awkward topic dugong');
    const sessionId = await ben.importSession();
    await ben.backend.handle({ method: 'shareSession', sessionId, share: true });
    await ana.backend.team.sync();
    const [hit] = (await ana.memory()).search('dugong').conversations;
    await ana.backend.handle({
      method: 'teamRemoveItem',
      kind: 'session',
      id: hit?.sessionId ?? '',
    });
    ben.transcript.user('More about the dugong');
    await ben.backend.sync();
    await ben.backend.team.sync();
    expect(await uploaded()).not.toContain('dugong');
    expect(ben.store.getSession(sessionId)?.ownership.visibility).toBe('private');
  });

  it('lets people remove what they shared from another computer', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    const { workspaceId, projectId } = await connectTeam(ana, ben);
    ben.transcript.user('Remote topic manatee');
    const sessionId = await ben.importSession();
    await ben.backend.handle({ method: 'shareSession', sessionId, share: true });

    const laptop = await developer('unused');
    await laptop.login(ben.id);
    await laptop.backend.handle({ method: 'teamLink', workspaceId, projectId });
    const [hit] = (await laptop.memory()).search('manatee').conversations;
    const id = hit?.sessionId ?? '';
    const page = await laptop.backend.handle({ method: 'conversation', sessionId: id, offset: 0 });
    expect(page?.canRemove).toBe(true);
    await laptop.backend.handle({ method: 'teamRemoveItem', kind: 'session', id });
    expect(await uploaded()).not.toContain('manatee');
    // The first computer notices, instead of uploading the rest of the conversation.
    await ben.backend.team.sync();
    expect(ben.store.getSession(sessionId)?.ownership.visibility).toBe('private');
  });

  it('does not claim a withdrawal that the present login cannot carry out', async () => {
    const ana = await developer('ana');
    ana.transcript.user('Signed out topic axolotl');
    const sessionId = await ana.importSession();
    await connectTeam(ana);
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    await ana.backend.handle({ method: 'teamSignOut' });
    await expect(ana.backend.handle({ method: 'teamUnlink' })).rejects.toThrow(
      '1 item is still on a team server',
    );
    expect(await uploaded()).toContain('axolotl');
    expect((await ana.status()).problem).toContain('not signed in with the account');

    // Someone else at this computer cannot do it either.
    const eve = await server.addUser('eve');
    await ana.login(eve);
    await ana.backend.team.sync();
    expect(await uploaded()).toContain('axolotl');
    expect((await ana.status()).problem).toContain('not signed in with the account');

    await ana.login();
    await ana.backend.team.sync();
    expect(await uploaded()).not.toContain('axolotl');
    expect((await ana.status()).problem).toBeNull();
  });

  it('removes an upload that arrives after it was withdrawn', async () => {
    const ana = await developer('ana');
    ana.transcript.user('Late topic pangolin');
    const sessionId = await ana.importSession();
    const { projectId } = await connectTeam(ana);
    const late = () =>
      server.rpc(ana.id, 'share_session', {
        p_project: projectId,
        p_session: { id: sessionId, agent_id: 'claude-code', title: 'pangolin' },
        p_messages: [],
      });
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    await ana.backend.handle({ method: 'shareSession', sessionId, share: false });
    await late();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 60_000 });
    try {
      await ana.backend.team.sync();
    } finally {
      vi.useRealTimers();
    }
    expect(await uploaded()).not.toContain('pangolin');

    // Sharing again sends everything again.
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    expect(await uploaded()).toContain('Late topic pangolin');
  });

  it('checks consent and account again before each item', async () => {
    const ana = await developer('ana');
    await connectTeam(ana);
    const project = (await ana.memory()).project.id;
    const save = async (title: string) =>
      (await ana.memory()).save({ kind: 'fact', title, body: 'x', createdBy: 'codex' }).id;
    const link = ana.store.team.getLink(project);
    if (!link) throw new Error('not connected');
    const ids = [await save('Fact bilby one'), await save('Fact bilby two')];

    /** Runs `action` while the first of two memories is on its way. */
    const during = async (action: () => void | Promise<void>) => {
      for (const id of ids) ana.store.team.shareMemory(link, id, 'project');
      server.before = async (name) => {
        if (name !== 'share_memory') return;
        server.before = null;
        await action();
      };
      await ana.backend.team.sync();
      return server.admin('select id from shared_memories where project_id = $1', [link.remoteId]);
    };
    const makePrivate = () => {
      for (const id of ids) ana.store.team.shareMemory(link, id, null);
    };
    expect(await during(makePrivate)).toHaveLength(1);
    await ana.backend.team.sync();
    expect(await uploaded()).not.toContain('bilby');

    const eve = await server.addUser('eve');
    expect(await during(() => ana.login(eve))).toHaveLength(1);
  });

  it('asks before giving people access to what is there already', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    const { projectId } = await connectTeam(ana, ben);
    const set = async (userIds: string[] | null) => {
      const before = ana.state.questions.length;
      await ana.backend.handle({ method: 'teamSetAccess', projectId, userIds });
      const access = (await ana.status()).workspaces[0]?.projects[0]?.access;
      return { asked: ana.state.questions.slice(before), access };
    };
    expect(await set([])).toEqual({ asked: [], access: [] });
    ana.state.answer = false;
    expect((await set([ben.id])).access).toEqual([]);
    expect((await set(null)).access).toEqual([]);
    ana.state.answer = true;
    const { asked, access } = await set([ben.id]);
    expect(asked[0]).toContain('Give ben access to "billing"');
    expect(access).toEqual([ben.id]);
  });

  it('names the workspace before joining it', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    await connectTeam(ana, ben);
    expect(ben.state.questions.find((q) => q.startsWith('Join'))).toMatch(
      /^Join "Payments"\?\nYou join as "ben"/,
    );
  });
});
