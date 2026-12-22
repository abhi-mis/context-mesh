import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProject } from '@contextmesh/core';
import { FakeSupabase } from '../../../tests/support/fake-supabase.js';
import { SERVER, company, type Developer } from './company.js';

let server: FakeSupabase;
let developer: ReturnType<typeof company>['developer'];
let connectTeam: ReturnType<typeof company>['connectTeam'];
let uploaded: ReturnType<typeof company>['uploaded'];
beforeAll(async () => {
  server = await FakeSupabase.start();
  ({ developer, connectTeam, uploaded } = company(server));
}, 60_000);
afterAll(() => server.close());

describe('Team', { timeout: 60_000 }, () => {
  it('does not use the network without a team server', async () => {
    const ana = await developer('ana', { signIn: false });
    const before = server.requests;
    ana.transcript.user('hello');
    await ana.importSession();
    await ana.backend.sync();
    await ana.backend.team.sync();
    await ana.backend.team.answerRequests();
    expect(await ana.status()).toMatchObject({ server: null, user: null, link: null });
    expect(server.requests).toBe(before);
  });

  it('uploads nothing until the user shares a conversation, and then only messages', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    ana.transcript.user('Why is EL-343 failing? AKIAIOSFODNN7EXAMPLE');
    ana.transcript.assistant('A stale lock file.');
    const sessionId = await ana.importSession();
    await ana.backend.handle({
      method: 'saveMemory',
      kind: 'decision',
      title: 'Private note',
      body: 'secret plan',
    });
    await connectTeam(ana, ben);
    expect(await uploaded()).not.toMatch(/EL-343|Private note|secret plan/);

    ana.state.answer = false;
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    expect(await uploaded()).not.toContain('EL-343');

    ana.state.answer = true;
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    expect(ana.state.questions.at(-1)).toContain('All 2 messages');
    expect(await uploaded()).toContain('EL-343');
    expect(await uploaded()).not.toMatch(/AKIAIOSFODNN7EXAMPLE|Private note/);

    await ben.backend.team.sync();
    const found = (await ben.memory()).search('stale lock');
    expect(found.conversations).toMatchObject([{ author: 'ana', text: 'A stale lock file.' }]);
    const history = (await ben.memory()).history(found.conversations[0]?.sessionId ?? '');
    expect(history?.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

    // Later messages follow.
    ana.transcript.user('Then fix it.');
    await ana.backend.sync();
    await ana.backend.team.sync();
    await ben.backend.team.sync();
    expect((await ben.memory()).search('Then fix').conversations).toHaveLength(1);

    // Only owners can remove what others shared, and Ben is a member.
    const teamSession = found.conversations[0]?.sessionId ?? '';
    await expect(
      ben.backend.handle({ method: 'teamRemoveItem', kind: 'session', id: teamSession }),
    ).rejects.toThrow('may not remove');

    // Withdrawn: gone from the server and from the teammate's computer.
    await ana.backend.handle({ method: 'shareSession', sessionId, share: false });
    expect(await uploaded()).not.toContain('EL-343');
    await ben.backend.team.sync();
    expect((await ben.memory()).search('stale lock').conversations).toEqual([]);
    expect((await ana.memory()).search('stale lock').conversations).toHaveLength(1);
  });

  it('withdraws what is deleted, also after the server was unreachable', async () => {
    const ana = await developer('ana');
    ana.transcript.user('Offline topic zebra');
    const sessionId = await ana.importSession();
    await connectTeam(ana);
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    expect(await uploaded()).toContain('zebra');

    server.offline = true;
    try {
      await expect(
        ana.backend.handle({ method: 'shareSession', sessionId, share: false }),
      ).rejects.toThrow('does not have it yet');
      await ana.backend.handle({ method: 'deleteProject' });
    } finally {
      server.offline = false;
    }
    expect(await uploaded()).toContain('zebra');
    await ana.backend.team.sync();
    expect(await uploaded()).not.toContain('zebra');
  });

  it('sends what was shared while offline as soon as the server is back', async () => {
    const ana = await developer('ana');
    ana.transcript.user('Delayed topic ocelot');
    const sessionId = await ana.importSession();
    await connectTeam(ana);
    server.offline = true;
    try {
      await expect(
        ana.backend.handle({ method: 'shareSession', sessionId, share: true }),
      ).rejects.toThrow('does not have it yet');
      expect((await ana.status()).problem).toContain('could not be reached');
    } finally {
      server.offline = false;
    }
    await ana.backend.team.sync();
    expect(await uploaded()).toContain('ocelot');
    expect((await ana.status()).problem).toBeNull();
  });

  it('makes things private when the project they belong to changes', async () => {
    const ana = await developer('ana');
    ana.transcript.user('Moved topic walrus');
    const sessionId = await ana.importSession();
    await connectTeam(ana);
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    const { project } = await ana.memory();
    const other = createProject('mapping', 'other', 'other');
    ana.store.mergeProjects(project.id, other);
    expect(ana.store.getSession(sessionId)?.ownership.visibility).toBe('private');
    await ana.backend.team.sync();
    expect(await uploaded()).not.toContain('walrus');
  });

  it('shares knowledge with one project or the whole workspace', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    const { workspaceId } = await connectTeam(ana);
    await ana.backend.handle({ method: 'teamInvite', workspaceId, role: 'member' });
    await ben.backend.handle({ method: 'teamJoin', link: ana.ide.clipboard });
    // Ben works on another project of the same workspace.
    await ben.backend.handle({ method: 'teamLink', workspaceId, projectId: null });

    const save = async (title: string) => {
      const memory = (await ana.memory()).save({
        kind: 'convention',
        title,
        body: 'x',
        createdBy: 'codex',
      });
      return memory.id;
    };
    const id = await save('Amounts are integers in cents');
    await ana.backend.handle({ method: 'shareMemory', id, scope: 'project' });
    await ben.backend.team.sync();
    expect((await ben.memory()).memories()).toEqual([]);

    await ana.backend.handle({ method: 'shareMemory', id, scope: 'workspace' });
    await ben.backend.team.sync();
    expect((await ben.memory()).memories()).toMatchObject([
      { title: 'Amounts are integers in cents', author: 'ana' },
    ]);
    expect((await ben.memory()).search('cents').memories).toHaveLength(1);
  });

  it('lets assistants claim tasks, and tells the second one who was first', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    await connectTeam(ana, ben);
    /** The MCP server asks through the database; the IDE carries it out. */
    const ask = async (who: Developer, action: 'claim' | 'done') => {
      const { team } = await who.memory();
      if (!team) throw new Error('not connected');
      const answer = team.request(
        action === 'claim'
          ? { type: 'claim', key: 'EL-343', title: 'Fix it', agent: 'codex', gitBranch: 'fix' }
          : { type: 'release', key: 'EL-343', done: true },
      );
      await who.backend.team.answerRequests();
      return answer;
    };
    expect(await ask(ana, 'claim')).toEqual({ ok: true, message: 'Claimed.' });
    const refused = await ask(ben, 'claim');
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/ana has been working on it since .* on branch fix/);
    await ben.backend.team.sync();
    expect((await ben.memory()).team?.tasks()).toMatchObject([{ key: 'el-343', holder: 'ana' }]);
    expect((await ask(ben, 'done')).ok).toBe(false);
    expect((await ask(ana, 'done')).ok).toBe(true);
    expect((await ask(ben, 'claim')).ok).toBe(true);
  });

  it('explains when no IDE can carry out a request', async () => {
    const ana = await developer('ana');
    await connectTeam(ana);
    const outcome = await (
      await ana.memory()
    ).team?.request({
      type: 'release',
      key: 'x',
      done: true,
    });
    expect(outcome).toMatchObject({ ok: false, message: /Nothing was changed/ });
  });

  it('shows activity only while its owner agrees, and finds overlapping changes', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    const { projectId } = await connectTeam(ana, ben);
    const rows = () => server.admin('select * from activity where project_id = $1', [projectId]);
    expect(await rows()).toEqual([]);
    await ana.backend.handle({ method: 'teamShareActivity', share: true });
    expect(await rows()).toHaveLength(1);

    // The folder is not a repository here, so state the changes directly.
    await server.admin("update activity set files = '{src/a.ts,src/b.ts}', git_branch = 'fix'");
    await ben.backend.team.sync();
    const { team } = await ben.memory();
    expect(team?.activity()).toMatchObject([{ name: 'ana', active: true, isUser: false }]);
    expect(team?.conflicts(['src/B.ts', 'src/c.ts'])).toMatchObject([
      { name: 'ana', gitBranch: 'fix', files: ['src/b.ts'] },
    ]);
    await ana.backend.handle({ method: 'teamShareActivity', share: false });
    expect(await rows()).toEqual([]);
  });

  it('deletes the local copy when access is lost', async () => {
    const ana = await developer('ana');
    const ben = await developer('ben');
    ana.transcript.user('Team topic narwhal');
    const sessionId = await ana.importSession();
    const { workspaceId } = await connectTeam(ana, ben);
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    await ben.backend.team.sync();
    expect((await ben.memory()).search('narwhal').conversations).toHaveLength(1);

    await ana.backend.handle({ method: 'teamRemoveMember', workspaceId, userId: ben.id });
    await ben.backend.team.sync();
    expect((await ben.status()).link).toBeNull();
    expect((await ben.status()).problem).toContain('no longer have access');
    expect((await ben.memory()).search('narwhal').conversations).toEqual([]);
  });

  it('joins through a link before a server is set, after asking about the server', async () => {
    const ana = await developer('ana');
    await ana.backend.handle({ method: 'teamCreateWorkspace', name: 'Payments' });
    const workspaceId = (await ana.status()).workspaces[0]?.id ?? '';
    await ana.backend.handle({ method: 'teamInvite', workspaceId, role: 'viewer' });
    const link = ana.ide.clipboard;

    const ben = await developer('ben', { signIn: false });
    ben.state.answer = false;
    await ben.backend.handle({ method: 'teamJoin', link });
    expect(ben.ide.server).toBeNull();
    ben.state.answer = true;
    await ben.backend.handle({ method: 'teamJoin', link });
    expect(ben.state.questions.at(-1)).toContain('team.example');
    expect(ben.ide.browser).toHaveLength(1);
    await ben.backend.team.finishSignIn(ben.id);
    expect((await ben.status()).workspaces).toMatchObject([{ name: 'Payments', role: 'viewer' }]);
    await expect(ben.backend.handle({ method: 'teamJoin', link: 'https://x' })).rejects.toThrow(
      'not a complete',
    );
  });

  it('guides the first person through setting up a server', async () => {
    const ana = await developer('ana', { signIn: false });
    const step = (step: 'database' | 'github-app') =>
      ana.backend.handle({ method: 'teamSetupStep', step });
    const ref = 'abcdefghijklmnopqrst';
    server.hasDatabase = false;
    server.hasGitHub = false;
    try {
      // The address of the dashboard is what people see, so it must work too.
      await ana.backend.handle({
        method: 'teamSetServer',
        url: `https://supabase.com/dashboard/project/${ref}/settings/api-keys`,
        key: SERVER.key,
      });
      expect(ana.ide.server?.url).toBe(`https://${ref}.supabase.co`);
      expect((await ana.status()).setup).toMatchObject({
        problem: null,
        hosted: true,
        database: false,
        github: false,
        ready: false,
      });
      await expect(ana.backend.handle({ method: 'teamSignIn' })).rejects.toThrow('not completely');
      expect(ana.ide.browser).toEqual([]);

      await step('database');
      expect(ana.ide.clipboard).toBe('create schema private;');
      expect(ana.ide.browser.at(-1)).toBe(`https://supabase.com/dashboard/project/${ref}/sql/new`);
      await step('github-app');
      expect(ana.ide.clipboard).toBe(`https://${ref}.supabase.co/auth/v1/callback`);
    } finally {
      server.hasDatabase = true;
      server.hasGitHub = true;
    }
    await ana.backend.handle({ method: 'teamCheckServer' });
    expect((await ana.status()).setup?.ready).toBe(true);
    await ana.login();
    expect(await ana.status()).toMatchObject({ setup: null, user: { name: 'ana' } });
  });

  it('does not save a wrong address or key, and can use another server', async () => {
    const ana = await developer('ana', { signIn: false });
    const set = (key: string) =>
      ana.backend.handle({ method: 'teamSetServer', url: SERVER.url, key });
    await expect(set('sb_publishable_wrong')).rejects.toThrow('does not accept this key');
    server.offline = true;
    try {
      await expect(set(SERVER.key)).rejects.toThrow('could not be reached');
    } finally {
      server.offline = false;
    }
    expect(ana.ide.server).toBeNull();
    await set(SERVER.key);
    await ana.login();
    ana.state.answer = false;
    await ana.backend.handle({ method: 'teamForgetServer' });
    expect(ana.ide.server).toEqual(SERVER);
    ana.state.answer = true;
    await ana.backend.handle({ method: 'teamForgetServer' });
    expect(await ana.status()).toMatchObject({ server: null, setup: null, user: null });
  });

  it('refuses keys that bypass the rules, and unencrypted servers', async () => {
    const ana = await developer('ana', { signIn: false });
    const set = (url: string, key: string) =>
      ana.backend.handle({ method: 'teamSetServer', url, key });
    const serviceRole = `x.${Buffer.from('{"role":"service_role"}').toString('base64url')}.x`;
    await expect(set(SERVER.url, 'sb_secret_abc')).rejects.toThrow('publishable');
    await expect(set(SERVER.url, serviceRole)).rejects.toThrow('publishable');
    await expect(set('http://team.example', SERVER.key)).rejects.toThrow('https');
    await set(`${SERVER.url}/`, SERVER.key);
    expect(ana.ide.server).toEqual(SERVER);
  });

  it('survives text that Postgres would refuse', async () => {
    const ana = await developer('ana');
    ana.transcript.user(`odd \0 text ${'x'.repeat(49_989)}😀 end`);
    const sessionId = await ana.importSession();
    await connectTeam(ana);
    await ana.backend.handle({ method: 'shareSession', sessionId, share: true });
    expect(await uploaded()).toContain('odd  text');
  });
});
