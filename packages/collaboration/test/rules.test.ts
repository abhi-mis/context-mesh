import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeSupabase } from '../../../tests/support/fake-supabase.js';

/** The database rules, attacked directly as the REST API would allow. */
let server: FakeSupabase;
beforeAll(async () => {
  server = await FakeSupabase.start();
}, 60_000);
afterAll(() => server.close());

const TABLES = [
  'workspaces',
  'members',
  'projects',
  'project_members',
  'invitations',
  'shared_sessions',
  'shared_messages',
  'shared_memories',
  'tasks',
  'activity',
];
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const session = {
  id: 's1',
  agent_id: 'codex',
  title: 'EL-343',
  updated_at: '2026-01-01T00:00:00Z',
};
const message = (id: string, body = 'text') => ({
  id,
  role: 'user',
  body,
  sent_at: '2026-01-01T00:00:00Z',
});
const memory = (id: string) => ({
  id,
  kind: 'decision',
  title: 'Use FTS5',
  body: 'because',
  created_by: 'codex',
  created_at: '2026-01-01T00:00:00Z',
});

async function invite(owner: string, workspace: string, role = 'member', uses = 5) {
  const token = randomUUID();
  await server.rpc(owner, 'create_invitation', {
    p_workspace: workspace,
    p_token_hash: hash(token),
    p_role: role,
    p_days: 7,
    p_uses: uses,
  });
  return token;
}

const accept = (user: string, token: string) =>
  server.rpc(user, 'accept_invitation', { p_token: token });

/** A workspace with an owner, a member, a viewer, and someone who does not belong to it. */
async function team() {
  const [owner, member, viewer, outsider] = await Promise.all(
    ['olga', 'mei', 'vic', 'out'].map((name) => server.addUser(name)),
  );
  if (!owner || !member || !viewer || !outsider) throw new Error('unreachable');
  const workspace = String(await server.rpc(owner, 'create_workspace', { p_name: 'Team' }));
  await accept(member, await invite(owner, workspace));
  await accept(viewer, await invite(owner, workspace, 'viewer'));
  const project = String(
    await server.rpc(owner, 'create_project', {
      p_workspace: workspace,
      p_name: 'billing',
      p_remote_key: 'github.com/x/billing',
    }),
  );
  const share = (user: string, messages = [message('m1')], id = 's1') =>
    server.rpc(user, 'share_session', {
      p_project: project,
      p_session: { ...session, id },
      p_messages: messages,
    });
  const claim = (user: string, key = 'EL-343') =>
    server.rpc(user, 'claim_task', {
      p_project: project,
      p_key: key,
      p_title: 'Fix it',
      p_agent: 'codex',
      p_git_branch: 'main',
    }) as Promise<{ claimed_by: string; done_at: string | null }[]>;
  const pull = (user: string, version: string | null = null) =>
    server.rpc(user, 'pull', { p_project: project, p_version: version }) as Promise<{
      version: string;
      activity: { user_id: string }[];
      content: { sessions: unknown[]; memories: { id: string }[]; tasks: unknown[] } | null;
    } | null>;
  return { owner, member, viewer, outsider, workspace, project, share, claim, pull };
}

describe('team database rules', { timeout: 30_000 }, () => {
  it('gives anonymous callers nothing', async () => {
    const { project } = await team();
    for (const table of TABLES) {
      await expect(server.query(null, `select * from ${table}`)).rejects.toThrow(
        'permission denied',
      );
    }
    const functions = (await server.admin(
      "select oid::regprocedure::text as f from pg_proc where pronamespace = 'public'::regnamespace",
    )) as { f: string }[];
    expect(functions.length).toBeGreaterThan(15);
    for (const { f } of functions) {
      const [row] = await server.admin(
        "select has_function_privilege('anon', $1, 'execute') as ok",
        [f],
      );
      expect(row, f).toEqual({ ok: false });
    }
    await expect(server.rpc(null, 'pull', { p_project: project, p_version: null })).rejects.toThrow(
      'permission denied',
    );
  });

  it('protects every table with row level security', async () => {
    const rows = await server.admin(
      "select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity",
    );
    expect(rows).toEqual([]);
  });

  it('hides everything from people outside the workspace', async () => {
    const { owner, member, outsider, project, workspace, share, claim, pull } = await team();
    await share(member);
    await server.rpc(member, 'share_memory', {
      p_project: project,
      p_memory: memory('k1'),
      p_workspace_wide: true,
    });
    await claim(member);
    await server.rpc(member, 'report_activity', {
      p_project: project,
      p_agents: ['codex'],
      p_git_branch: 'main',
      p_files: ['a.ts'],
    });
    await invite(owner, workspace);

    for (const table of TABLES) {
      const columns = table === 'invitations' ? 'id' : '*';
      expect(await server.query(outsider, `select ${columns} from ${table}`), table).toEqual([]);
    }
    expect(await pull(outsider)).toBeFalsy();
    expect(await server.rpc(outsider, 'list_workspaces')).toEqual([]);
    expect(
      await server.rpc(outsider, 'read_messages', {
        p_project: project,
        p_owner: member,
        p_session: 's1',
        p_after: 0,
      }),
    ).toEqual([]);
    await expect(share(outsider)).rejects.toThrow('not_allowed');
    await expect(claim(outsider)).rejects.toThrow('not_allowed');
    await expect(
      server.rpc(outsider, 'create_project', {
        p_workspace: workspace,
        p_name: 'x',
        p_remote_key: null,
      }),
    ).rejects.toThrow('not_allowed');
  });

  it('does not let members change membership or tasks around the functions', async () => {
    const { member, outsider, workspace, project } = await team();
    for (const sql of [
      `insert into members values ('${workspace}', '${outsider}', 'owner', 'x')`,
      `update members set role = 'owner' where user_id = '${member}'`,
      `delete from members`,
      `insert into project_members values ('${project}', '${member}')`,
      `update projects set restricted = false`,
      `update tasks set claimed_by = '${member}'`,
      `delete from workspaces`,
      `select token_hash from invitations`,
      `update shared_sessions set owner_id = '${outsider}'`,
      `update shared_messages set body = 'forged'`,
    ]) {
      await expect(server.query(member, sql), sql).rejects.toThrow('permission denied');
    }
    for (const [name, args] of Object.entries({
      set_member_role: { p_workspace: workspace, p_user: member, p_role: 'owner' },
      delete_workspace: { p_workspace: workspace },
      delete_project: { p_project: project },
      set_project_access: { p_project: project, p_users: [member] },
      create_invitation: {
        p_workspace: workspace,
        p_token_hash: hash('x'),
        p_role: 'member',
        p_days: 1,
        p_uses: 1,
      },
    })) {
      await expect(server.rpc(member, name, args), name).rejects.toThrow('not_allowed');
    }
  });

  it('does not let anyone write in the name of someone else', async () => {
    const { owner, member, project, share } = await team();
    await share(member);
    await expect(
      server.query(
        owner,
        `insert into shared_sessions (project_id, owner_id, id, agent_id, title)
         values ($1, $2, 'forged', 'codex', 'x')`,
        [project, member],
      ),
    ).rejects.toThrow('row-level security');
    await expect(
      server.query(
        owner,
        `insert into shared_messages (project_id, owner_id, session_id, id, ordinal, role, body, sent_at)
         values ($1, $2, 's1', 'forged', 9, 'user', 'x', now())`,
        [project, member],
      ),
    ).rejects.toThrow('row-level security');
    await expect(
      server.query(
        owner,
        `insert into activity (project_id, user_id, agents, files) values ($1, $2, '{}', '{}')`,
        [project, member],
      ),
    ).rejects.toThrow('permission denied');
  });

  it('lets viewers read but not write', async () => {
    const { member, viewer, project, share, claim, pull } = await team();
    await share(member);
    expect((await pull(viewer))?.content?.sessions).toHaveLength(1);
    await expect(share(viewer)).rejects.toThrow('row-level security');
    await expect(claim(viewer)).rejects.toThrow('not_allowed');
    expect(
      await server.rpc(viewer, 'unshare', {
        p_project: project,
        p_kind: 'session',
        p_owner: member,
        p_id: 's1',
      }),
    ).toBe(false);
  });

  it('limits a restricted project to the chosen people', async () => {
    const { owner, member, viewer, workspace, project, share, pull } = await team();
    await share(owner);
    await server.rpc(member, 'share_memory', {
      p_project: project,
      p_memory: memory('wide'),
      p_workspace_wide: true,
    });
    await server.rpc(owner, 'set_project_access', { p_project: project, p_users: [viewer] });
    expect(await pull(member)).toBeFalsy();
    expect(await pull(viewer)).toBeTruthy();
    expect(await pull(owner)).toBeTruthy();
    await expect(
      server.rpc(member, 'create_project', {
        p_workspace: workspace,
        p_name: 'again',
        p_remote_key: 'github.com/x/billing',
      }),
    ).rejects.toThrow('restricted_project');

    // Workspace-wide knowledge stays visible from the other projects, by its author's choice.
    const other = String(
      await server.rpc(member, 'create_project', {
        p_workspace: workspace,
        p_name: 'web',
        p_remote_key: null,
      }),
    );
    const seen = (await server.rpc(member, 'pull', { p_project: other, p_version: null })) as {
      content: { memories: { id: string }[]; sessions: unknown[] };
    };
    expect(seen.content.memories.map((m) => m.id)).toEqual(['wide']);
    expect(seen.content.sessions).toEqual([]);

    await server.rpc(owner, 'set_project_access', { p_project: project, p_users: null });
    expect(await pull(member)).toBeTruthy();
  });

  it('honours expiry, number of uses and revocation of invitations', async () => {
    const { owner, member, outsider, workspace } = await team();
    const other = await server.addUser('other');
    await expect(accept(outsider, 'guess')).rejects.toThrow('invalid_invitation');

    const once = await invite(owner, workspace, 'member', 1);
    await accept(member, once); // Already a member, so this uses nothing up.
    await accept(outsider, once);
    await expect(accept(other, once)).rejects.toThrow('invalid_invitation');

    const expired = await invite(owner, workspace);
    await server.admin('update invitations set expires_at = now() where token_hash = $1', [
      Buffer.from(hash(expired), 'hex'),
    ]);
    await expect(accept(other, expired)).rejects.toThrow('invalid_invitation');

    const revoked = await invite(owner, workspace);
    const [row] = (await server.admin('select id from invitations where token_hash = $1', [
      Buffer.from(hash(revoked), 'hex'),
    ])) as { id: string }[];
    await expect(
      server.rpc(member, 'revoke_invitation', { p_invitation: row?.id }),
    ).rejects.toThrow('not_allowed');
    await server.rpc(owner, 'revoke_invitation', { p_invitation: row?.id });
    await expect(accept(other, revoked)).rejects.toThrow('invalid_invitation');
  });

  it('gives a task to one person at a time', async () => {
    const { owner, member, project, claim } = await team();
    expect((await claim(member))[0]?.claimed_by).toBe(member);
    expect((await claim(owner, ' el-343 '))[0]?.claimed_by).toBe(member);
    const release = (user: string, done: boolean) =>
      server.rpc(user, 'release_task', { p_project: project, p_key: 'EL-343', p_done: done });
    const third = await server.addUser('third');
    await expect(release(third, true)).rejects.toThrow('not_allowed');
    expect(await release(member, true)).toBe(true);
    expect((await claim(owner))[0]).toMatchObject({ claimed_by: owner, done_at: null });
    expect(await release(member, false)).toBe(false);
    expect(await release(owner, false)).toBe(true);
  });

  it('numbers messages without gaps and ignores repeated ones', async () => {
    const { member, project, share } = await team();
    await share(member, [message('a'), message('b')]);
    await share(member, [message('b'), message('c')]);
    const rows = await server.rpc(member, 'read_messages', {
      p_project: project,
      p_owner: member,
      p_session: 's1',
      p_after: 0,
    });
    expect(rows).toMatchObject([
      { id: 'a', ordinal: 1 },
      { id: 'b', ordinal: 2 },
      { id: 'c', ordinal: 3 },
    ]);
  });

  it('reports content only when something changed', async () => {
    const { owner, member, project, share, pull } = await team();
    await share(member);
    const first = await pull(owner);
    expect(first?.content).not.toBeNull();
    expect((await pull(owner, first?.version))?.content).toBeNull();
    await server.rpc(member, 'share_memory', {
      p_project: project,
      p_memory: memory('k'),
      p_workspace_wide: false,
    });
    expect((await pull(owner, first?.version))?.content?.memories).toHaveLength(1);
  });

  it('withdraws what a leaving person shared, and always keeps an owner', async () => {
    const { owner, member, viewer, workspace, project, share, claim, pull } = await team();
    await share(member);
    await claim(member);
    const remove = (by: string, user: string) =>
      server.rpc(by, 'remove_member', { p_workspace: workspace, p_user: user });
    await expect(remove(member, viewer)).rejects.toThrow('not_allowed');
    await expect(remove(owner, owner)).rejects.toThrow('last_owner');
    await expect(
      server.rpc(owner, 'set_member_role', {
        p_workspace: workspace,
        p_user: owner,
        p_role: 'viewer',
      }),
    ).rejects.toThrow('last_owner');
    await remove(member, member);
    expect((await pull(owner))?.content).toMatchObject({ sessions: [], tasks: [] });
    expect(await pull(member)).toBeFalsy();

    // Someone removed by an owner can still withdraw their own content, and nothing else.
    const second = await server.addUser('second');
    await accept(second, await invite(owner, workspace));
    await share(second);
    await share(owner, [message('o')], 'owned');
    await remove(owner, second);
    const unshare = (id: string, by: string) =>
      server.rpc(second, 'unshare', {
        p_project: project,
        p_kind: 'session',
        p_owner: by,
        p_id: id,
      });
    expect(await unshare('owned', owner)).toBe(false);
    expect(await unshare('s1', second)).toBe(true);
    await expect(share(second)).rejects.toThrow('not_allowed');
  });

  it('does not let someone removed or demoted come back with an open invitation', async () => {
    const { owner, member, workspace } = await team();
    const setRole = (user: string, role: string) =>
      server.rpc(owner, 'set_member_role', { p_workspace: workspace, p_user: user, p_role: role });
    const remove = (by: string, user: string) =>
      server.rpc(by, 'remove_member', { p_workspace: workspace, p_user: user });

    const known = await invite(owner, workspace);
    await setRole(member, 'viewer');
    await remove(member, member);
    await expect(accept(member, known)).rejects.toThrow('invalid_invitation');

    await accept(member, await invite(owner, workspace));
    const second = await invite(owner, workspace);
    await remove(owner, member);
    await expect(accept(member, second)).rejects.toThrow('invalid_invitation');

    // An owner can create a link, and then leave.
    await accept(member, await invite(owner, workspace));
    await setRole(member, 'owner');
    const own = await invite(member, workspace);
    await remove(member, member);
    await expect(accept(member, own)).rejects.toThrow('invalid_invitation');

    // Someone else leaving, or a promotion, does not disturb open invitations.
    const other = await server.addUser('other');
    await accept(other, await invite(owner, workspace));
    const open = await invite(owner, workspace);
    await remove(other, other);
    await accept(other, open);
    await setRole(other, 'owner');
    await accept(await server.addUser('last'), open);
  });

  it('takes names from GitHub, not from what people say about themselves', async () => {
    const { owner, workspace } = await team();
    const impostor = await server.addUser('eve');
    await server.admin('update auth.users set raw_user_meta_data = $2 where id = $1', [
      impostor,
      JSON.stringify({ user_name: 'olga', name: 'olga' }),
    ]);
    const token = await invite(owner, workspace);
    expect(await server.rpc(impostor, 'preview_invitation', { p_token: token })).toEqual({
      workspace: 'Team',
      role: 'member',
      name: 'eve',
    });
    await accept(impostor, token);
    const byMail = await server.addUser('mail');
    await server.admin('delete from auth.identities where user_id = $1', [byMail]);
    await accept(byMail, token);
    const names = await server.admin(
      'select display_name from members where workspace_id = $1 order by joined_at',
      [workspace],
    );
    expect(names).toEqual(
      ['olga', 'mei', 'vic', 'eve', `user-${byMail.slice(0, 8)}`].map((display_name) => ({
        display_name,
      })),
    );
    await expect(server.rpc(impostor, 'preview_invitation', { p_token: 'guess' })).rejects.toThrow(
      'invalid_invitation',
    );
  });

  it('refuses lists that would break the reader', async () => {
    const { member, project } = await team();
    for (const [agents, files] of [
      ["'{null}'", "'{}'"],
      ["'{codex}'", "'{a.ts,null}'"],
      ["'{codex}'", "'{{a.ts,b.ts}}'"],
      ["'{codex}'", "array[repeat('x', 1001)]"],
      ["'{codex}'", "array_fill(repeat('x', 900), array[100])"],
      ["array_fill('codex'::text, array[21])", "'{}'"],
      ["'{codex}'", "array_fill('a'::text, array[201])"],
    ]) {
      await expect(
        server.query(
          member,
          `insert into activity (project_id, agents, files) values ('${project}', ${agents}, ${files})`,
        ),
        `${agents} ${files}`,
      ).rejects.toThrow('check constraint');
    }
    await expect(server.query(member, "update activity set seen_at = 'infinity'")).rejects.toThrow(
      'permission denied',
    );
  });

  it('does not accept times from the future, or none at all', async () => {
    const { member, project, share } = await team();
    for (const [id, at] of Object.entries({ a: 'infinity', b: '-infinity', c: '2999-01-01' })) {
      await server.rpc(member, 'share_memory', {
        p_project: project,
        p_memory: { ...memory(id), created_at: at },
        p_workspace_wide: false,
      });
      await share(member, [{ ...message(id), sent_at: at }], id);
      await server.query(member, 'update shared_sessions set updated_at = $1', [at]);
    }
    const [row] = await server.query(
      member,
      `select
         (select bool_and(created_at between '2000-01-01Z' and now()) from shared_memories) as memories,
         (select bool_and(sent_at between '2000-01-01Z' and now()) from shared_messages) as messages,
         (select bool_and(updated_at between '2000-01-01Z' and now()) from shared_sessions) as sessions`,
    );
    expect(row).toEqual({ memories: true, messages: true, sessions: true });
  });

  it('limits how much one person can store', async () => {
    const { owner, member, project, workspace, share } = await team();
    const fill = (user: string, prefix: string, n: number) =>
      server.query(
        user,
        `insert into shared_memories (project_id, id, kind, title, body, created_by, created_at)
         select $1, $2 || n, 'fact', 'x', '', 'x', now() from generate_series(1, $3::int) n`,
        [project, prefix, n],
      );
    await expect(fill(member, 'a', 2001)).rejects.toThrow('too_much');
    await fill(member, 'a', 2000);
    await expect(fill(member, 'b', 1)).rejects.toThrow('too_much');
    await fill(owner, 'a', 1);

    await expect(
      server.query(
        member,
        `insert into shared_sessions (project_id, id, agent_id, title)
         select $1, 's' || n, 'codex', 'x' from generate_series(1, 1001) n`,
        [project],
      ),
    ).rejects.toThrow('too_much');

    // A very long conversation is cut off.
    await share(member);
    await server.admin('update shared_sessions set messages = 19999 where project_id = $1', [
      project,
    ]);
    await share(member, [message('m2'), message('m3')]);
    const [count] = await server.admin(
      'select messages from shared_sessions where project_id = $1',
      [project],
    );
    expect(count).toEqual({ messages: 20_000 });

    await server.admin(
      "insert into projects (workspace_id, name) select $1, 'x' from generate_series(1, 199)",
      [workspace],
    );
    await expect(
      server.rpc(member, 'create_project', {
        p_workspace: workspace,
        p_name: 'x',
        p_remote_key: null,
      }),
    ).rejects.toThrow('too_much');
  });

  it('keeps what an owner removed away, but not what its author withdrew', async () => {
    const { owner, member, project, share } = await team();
    const unshare = (by: string, kind: string, id: string) =>
      server.rpc(by, 'unshare', { p_project: project, p_kind: kind, p_owner: member, p_id: id });
    const shareMemory = () =>
      server.rpc(member, 'share_memory', {
        p_project: project,
        p_memory: memory('k1'),
        p_workspace_wide: false,
      });
    await share(member);
    expect(await unshare(member, 'session', 's1')).toBe(true);
    await share(member);
    expect(await unshare(owner, 'session', 's1')).toBe(true);
    await expect(share(member, [message('m2')])).rejects.toThrow('removed_by_owner');
    await expect(
      server.query(
        member,
        "insert into shared_sessions (project_id, id, agent_id, title) values ($1, 's1', 'codex', 'x')",
        [project],
      ),
    ).rejects.toThrow('removed_by_owner');
    await expect(server.query(member, 'delete from private.removals')).rejects.toThrow(
      'permission denied',
    );
    await shareMemory();
    expect(await unshare(owner, 'memory', 'k1')).toBe(true);
    await expect(shareMemory()).rejects.toThrow('removed_by_owner');
    await share(owner); // The same id of someone else is another item.
  });

  it('takes tasks and activity from people who lose access to a project', async () => {
    const { owner, member, project, claim, pull } = await team();
    await claim(member);
    await claim(owner, 'EL-1');
    await server.rpc(member, 'report_activity', {
      p_project: project,
      p_agents: ['codex'],
      p_git_branch: null,
      p_files: [],
    });
    await server.rpc(owner, 'set_project_access', { p_project: project, p_users: [] });
    const state = await pull(owner);
    expect(state?.activity).toEqual([]);
    expect(state?.content?.tasks).toMatchObject([{ key: 'el-1' }]);
    expect((await claim(owner))[0]?.claimed_by).toBe(owner);
  });

  it('does not reveal activity in a restricted project to the others', async () => {
    const { owner, member, workspace, project, share, claim } = await team();
    await server.rpc(owner, 'set_project_access', { p_project: project, p_users: [] });
    const version = async () =>
      (await server.query(member, 'select version from workspaces where id = $1', [workspace]))[0];
    const before = await version();
    const shareMemory = (wide: boolean) =>
      server.rpc(owner, 'share_memory', {
        p_project: project,
        p_memory: memory(`wide-${wide}`),
        p_workspace_wide: wide,
      });
    await share(owner);
    await claim(owner);
    await shareMemory(false);
    expect(await version()).toEqual(before);
    await shareMemory(true);
    expect(await version()).not.toEqual(before);
  });

  it('deletes a workspace with everything in it', async () => {
    const { owner, workspace, project, share, claim } = await team();
    await share(owner);
    await claim(owner);
    await server.rpc(owner, 'delete_workspace', { p_workspace: workspace });
    expect(
      await server.admin('select 1 from shared_messages where project_id = $1', [project]),
    ).toEqual([]);
  });
});
