-- ContextMesh team collaboration.
--
-- Security model:
--   * Row Level Security decides what a signed-in user can read. It must hold on its own, because
--     every table in `public` can also be reached directly through the REST API.
--   * Membership, invitations, projects and tasks change only through the functions marked
--     `security definer`, which check the caller. The caller has no write privilege on the tables.
--   * Shared content is written by its owner only, with the caller's own privileges.
--   * Triggers check what policies cannot: sizes, times, and what an owner removed.
--   * `anon` (not signed in) can do nothing.

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

/** At most `p_count` texts of at most `p_length` characters, none of them null, 20,000 in total. */
create function private.valid_texts(p_items text[], p_count integer, p_length integer)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(array_ndims(p_items), 1) = 1 and count(*) <= p_count
    and count(*) = count(item) and coalesce(max(char_length(item)), 0) <= p_length
    and coalesce(sum(char_length(item)), 0) <= 20000
  from unnest(p_items) as i (item)
$$;

-- Tables -------------------------------------------------------------------------------------

create table public.workspaces (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) between 1 and 100),
  -- Raised whenever something every member can see changes, so clients can poll cheaply.
  version    bigint not null default 0,
  created_at timestamptz not null default now()
);

create table public.members (
  workspace_id uuid not null references public.workspaces on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  role         text not null check (role in ('owner', 'member', 'viewer')),
  display_name text not null check (char_length(display_name) between 1 and 80),
  joined_at    timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index members_user on public.members (user_id);

create table public.projects (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces on delete cascade,
  name         text not null check (char_length(name) between 1 and 100),
  -- Normalized Git remote. A hint for linking the right project, never proof of access.
  remote_key   text check (char_length(remote_key) <= 500),
  -- If true, only owners and the people in project_members can see the project.
  restricted   boolean not null default false,
  version      bigint not null default 0,
  created_at   timestamptz not null default now(),
  unique (workspace_id, remote_key)
);

create table public.project_members (
  project_id uuid not null references public.projects on delete cascade,
  user_id    uuid not null references auth.users (id) on delete cascade,
  primary key (project_id, user_id)
);

create table public.invitations (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces on delete cascade,
  -- SHA-256 of the token in the link. The token itself never reaches the database.
  token_hash   bytea not null unique,
  role         text not null check (role in ('member', 'viewer')),
  uses_left    integer not null check (uses_left >= 0),
  expires_at   timestamptz not null,
  created_at   timestamptz not null default now()
);
create index invitations_workspace on public.invitations (workspace_id);

create table public.shared_sessions (
  project_id uuid not null references public.projects on delete cascade,
  owner_id   uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id         text not null check (char_length(id) between 1 and 100),
  agent_id   text not null check (agent_id ~ '^[a-z][a-z0-9-]{0,49}$'),
  title      text not null check (char_length(title) <= 500),
  git_branch text check (char_length(git_branch) <= 300),
  updated_at timestamptz,
  messages   integer not null default 0 check (messages between 0 and 20000),
  shared_at  timestamptz not null default now(),
  primary key (project_id, owner_id, id)
);

create table public.shared_messages (
  project_id uuid not null,
  owner_id   uuid not null default auth.uid(),
  session_id text not null,
  id         text not null check (char_length(id) between 1 and 100),
  -- Position in the order of arrival, starting at 1 without gaps.
  ordinal    integer not null check (ordinal between 1 and 20000),
  role       text not null check (role in ('user', 'assistant')),
  body       text not null check (char_length(body) <= 50000),
  sent_at    timestamptz not null,
  primary key (project_id, owner_id, session_id, id),
  unique (project_id, owner_id, session_id, ordinal),
  foreign key (project_id, owner_id, session_id)
    references public.shared_sessions (project_id, owner_id, id) on delete cascade
);

create table public.shared_memories (
  project_id     uuid not null references public.projects on delete cascade,
  owner_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id             text not null check (char_length(id) between 1 and 100),
  -- If true, every member of the workspace can read it, from any project.
  workspace_wide boolean not null default false,
  kind           text not null check (kind in ('decision', 'fact', 'bug-resolution', 'convention',
                                               'task', 'failed-approach', 'handoff')),
  title          text not null check (char_length(title) between 1 and 500),
  body           text not null check (char_length(body) <= 100000),
  created_by     text not null check (char_length(created_by) between 1 and 200),
  created_at     timestamptz not null,
  primary key (project_id, owner_id, id)
);

create table public.tasks (
  project_id uuid not null references public.projects on delete cascade,
  key        text not null check (key = lower(btrim(key)) and char_length(key) between 1 and 100),
  title      text not null check (char_length(title) between 1 and 300),
  claimed_by uuid references auth.users (id) on delete set null,
  agent      text check (char_length(agent) <= 200),
  git_branch text check (char_length(git_branch) <= 300),
  claimed_at timestamptz,
  done_at    timestamptz,
  primary key (project_id, key)
);

create table public.activity (
  project_id uuid not null references public.projects on delete cascade,
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  agents     text[] not null check (private.valid_texts(agents, 20, 100)),
  git_branch text check (char_length(git_branch) <= 300),
  -- Changed files, relative to the repository.
  files      text[] not null check (private.valid_texts(files, 200, 1000)),
  seen_at    timestamptz not null default now(),
  primary key (project_id, user_id)
);

-- What an owner removed for the whole team. Its author cannot share it there again, not even by
-- accident, which would happen with the next message of a conversation.
create table private.removals (
  project_id uuid not null references public.projects on delete cascade,
  owner_id   uuid not null references auth.users (id) on delete cascade,
  kind       text not null,
  id         text not null,
  primary key (project_id, owner_id, kind, id)
);

-- Who may do what ------------------------------------------------------------------------------
-- `security definer` lets these read the membership tables without recursing into their policies.

create function private.role_in(p_workspace uuid) returns text
language sql stable security definer set search_path = '' as $$
  select role from public.members where workspace_id = p_workspace and user_id = auth.uid()
$$;

create function private.my_workspaces() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select workspace_id from public.members where user_id = auth.uid()
$$;

/** The caller's role in the project's workspace, or null if they may not see the project. */
create function private.project_role(p_project uuid) returns text
language sql stable security definer set search_path = '' as $$
  select m.role
  from public.projects p
  join public.members m on m.workspace_id = p.workspace_id and m.user_id = auth.uid()
  where p.id = p_project
    and (not p.restricted or m.role = 'owner' or exists (
      select from public.project_members pm where pm.project_id = p.id and pm.user_id = m.user_id
    ))
$$;

create function private.can_write(p_project uuid) returns boolean
language sql stable set search_path = '' as $$
  select coalesce(private.project_role(p_project) in ('owner', 'member'), false)
$$;

/** Whether the caller belongs to the project's workspace, even if the project is restricted. */
create function private.workspace_role_of(p_project uuid) returns text
language sql stable security definer set search_path = '' as $$
  select private.role_in(workspace_id) from public.projects where id = p_project
$$;

create function private.require_owner(p_workspace uuid) returns void
language plpgsql stable set search_path = '' as $$
begin
  if private.role_in(p_workspace) is distinct from 'owner' then
    raise exception 'not_allowed';
  end if;
end
$$;

/**
 * Keeps the caller from being removed or demoted until the transaction ends. Otherwise something
 * shared at the same moment as its author leaves could stay behind.
 */
create function private.hold_membership(p_project uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform from public.members m
  join public.projects p on p.workspace_id = m.workspace_id
  where p.id = p_project and m.user_id = auth.uid()
  for share of m;
  if not found then raise exception 'not_allowed'; end if;
end
$$;

/**
 * The caller's GitHub login. Taken from the identity that GitHub confirmed, because people can change
 * their user metadata, and could otherwise appear under the name of a teammate.
 */
create function private.my_name() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select left(nullif(btrim(identity_data ->> 'user_name'), ''), 80) from auth.identities
     where user_id = auth.uid() and provider = 'github' limit 1),
    'user-' || left(auth.uid()::text, 8)
  )
$$;

-- Row Level Security ----------------------------------------------------------------------------

alter table public.workspaces      enable row level security;
alter table public.members         enable row level security;
alter table public.projects        enable row level security;
alter table public.project_members enable row level security;
alter table public.invitations     enable row level security;
alter table public.shared_sessions enable row level security;
alter table public.shared_messages enable row level security;
alter table public.shared_memories enable row level security;
alter table public.tasks           enable row level security;
alter table public.activity        enable row level security;

create policy read on public.workspaces for select to authenticated
  using (id in (select private.my_workspaces()));
create policy read on public.members for select to authenticated
  using (workspace_id in (select private.my_workspaces()));
create policy read on public.projects for select to authenticated
  using (private.project_role(id) is not null);
create policy read on public.project_members for select to authenticated
  using (private.project_role(project_id) is not null);
create policy read on public.invitations for select to authenticated
  using (private.role_in(workspace_id) = 'owner');
create policy read on public.tasks for select to authenticated
  using (private.project_role(project_id) is not null);

-- People keep access to what they shared themselves, so they can withdraw it after leaving.
-- Workspace owners can remove anything shared in their workspace.
create policy read on public.shared_sessions for select to authenticated
  using (owner_id = (select auth.uid()) or private.project_role(project_id) is not null);
create policy add on public.shared_sessions for insert to authenticated
  with check (owner_id = (select auth.uid()) and private.can_write(project_id));
create policy change on public.shared_sessions for update to authenticated
  using (owner_id = (select auth.uid()) and private.can_write(project_id))
  with check (owner_id = (select auth.uid()) and private.can_write(project_id));
create policy remove on public.shared_sessions for delete to authenticated
  using (owner_id = (select auth.uid()) or private.project_role(project_id) = 'owner');

create policy read on public.shared_messages for select to authenticated
  using (owner_id = (select auth.uid()) or private.project_role(project_id) is not null);
create policy add on public.shared_messages for insert to authenticated
  with check (owner_id = (select auth.uid()) and private.can_write(project_id));

create policy read on public.shared_memories for select to authenticated
  using (owner_id = (select auth.uid()) or private.project_role(project_id) is not null
    or (workspace_wide and private.workspace_role_of(project_id) is not null));
create policy add on public.shared_memories for insert to authenticated
  with check (owner_id = (select auth.uid()) and private.can_write(project_id));
create policy change on public.shared_memories for update to authenticated
  using (owner_id = (select auth.uid()) and private.can_write(project_id))
  with check (owner_id = (select auth.uid()) and private.can_write(project_id));
create policy remove on public.shared_memories for delete to authenticated
  using (owner_id = (select auth.uid()) or private.project_role(project_id) = 'owner');

create policy read on public.activity for select to authenticated
  using (user_id = (select auth.uid()) or private.project_role(project_id) is not null);
create policy add on public.activity for insert to authenticated
  with check (user_id = (select auth.uid()) and private.project_role(project_id) is not null);
create policy change on public.activity for update to authenticated
  using (user_id = (select auth.uid()) and private.project_role(project_id) is not null)
  with check (user_id = (select auth.uid()) and private.project_role(project_id) is not null);
create policy remove on public.activity for delete to authenticated
  using (user_id = (select auth.uid()));

-- Limits and checks that hold for direct access too -----------------------------------------------

/** Times decide what counts as the latest, so nobody can write one from the future, or `infinity`. */
create function private.past(p_time timestamptz) returns timestamptz
language sql stable set search_path = '' as $$
  select case when p_time is not null then least(greatest(p_time, '2000-01-01Z'), now()) end
$$;

create function private.check_item() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_kind text := case tg_table_name when 'shared_sessions' then 'session' else 'memory' end;
begin
  if v_kind = 'session' then
    new.updated_at := private.past(new.updated_at);
  else
    new.created_at := private.past(new.created_at);
  end if;
  if tg_op = 'INSERT' then
    if auth.uid() is not null then perform private.hold_membership(new.project_id); end if;
    if exists (
      select from private.removals r
      where r.project_id = new.project_id and r.owner_id = new.owner_id
        and r.kind = v_kind and r.id = new.id
    ) then
      raise exception 'removed_by_owner';
    end if;
    if v_kind = 'session' then
      new.messages := 0;
      new.shared_at := now();
    end if;
  end if;
  return new;
end
$$;
create trigger check_item before insert or update on public.shared_sessions
  for each row execute function private.check_item();
create trigger check_item before insert or update on public.shared_memories
  for each row execute function private.check_item();

create function private.check_message() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.sent_at := private.past(new.sent_at);
  return new;
end
$$;
create trigger check_message before insert on public.shared_messages
  for each row execute function private.check_message();

create function private.check_activity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null then perform private.hold_membership(new.project_id); end if;
  new.seen_at := now();
  return new;
end
$$;
create trigger check_activity before insert or update on public.activity
  for each row execute function private.check_activity();

/** One person must not be able to fill the team's database. The argument is the limit. */
create function private.check_quota() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_exceeded boolean;
begin
  execute format(
    'select exists (
       select from (select distinct project_id, owner_id from added) a
       where (select count(*) from public.%I t
              where t.project_id = a.project_id and t.owner_id = a.owner_id) > $1)',
    tg_table_name
  ) into v_exceeded using tg_argv[0]::integer;
  if v_exceeded then raise exception 'too_much'; end if;
  return null;
end
$$;
create trigger check_quota after insert on public.shared_sessions
  referencing new table as added for each statement execute function private.check_quota(1000);
create trigger check_quota after insert on public.shared_memories
  referencing new table as added for each statement execute function private.check_quota(2000);

/** Remembers what someone other than its author removed. */
create function private.note_removal() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into private.removals (project_id, owner_id, kind, id)
  select r.project_id, r.owner_id,
         case tg_table_name when 'shared_sessions' then 'session' else 'memory' end, r.id
  from removed r
  -- The project is gone already if the item disappears together with it.
  where r.owner_id <> auth.uid() and exists (select from public.projects where id = r.project_id)
  on conflict do nothing;
  return null;
end
$$;
create trigger note_removal after delete on public.shared_sessions
  referencing old table as removed for each statement execute function private.note_removal();
create trigger note_removal after delete on public.shared_memories
  referencing old table as removed for each statement execute function private.note_removal();

-- Version counters ------------------------------------------------------------------------------
-- The row lock this takes also makes versions become visible in the order they were assigned.
-- Always the workspace before the project, so that two transactions cannot wait for each other.

create function private.bump_version() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'members' then
    update public.workspaces set version = version + 1
    where id in (select workspace_id from changed);
    return null;
  end if;
  if tg_table_name = 'shared_memories' then
    -- Only for what the whole workspace can see. Otherwise everyone could tell when something
    -- happens in a restricted project. The only possible update is to make it visible, or not.
    update public.workspaces set version = version + 1
    where id in (
      select p.workspace_id from changed c join public.projects p on p.id = c.project_id
      where c.workspace_wide or tg_op = 'UPDATE'
    );
  end if;
  update public.projects set version = version + 1
  where id in (select project_id from changed);
  return null;
end
$$;

do $$
declare
  v_table text;
begin
  foreach v_table in array array['members', 'shared_sessions', 'shared_memories', 'tasks'] loop
    execute format('create trigger bump_insert after insert on public.%I
      referencing new table as changed for each statement execute function private.bump_version()',
      v_table);
    execute format('create trigger bump_update after update on public.%I
      referencing new table as changed for each statement execute function private.bump_version()',
      v_table);
    execute format('create trigger bump_delete after delete on public.%I
      referencing old table as changed for each statement execute function private.bump_version()',
      v_table);
  end loop;
end
$$;

-- Workspaces, membership and invitations ----------------------------------------------------------

create function public.create_workspace(p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  if (select count(*) from public.members where user_id = auth.uid() and role = 'owner') >= 20 then
    raise exception 'too_much';
  end if;
  insert into public.workspaces (name) values (p_name) returning id into v_id;
  insert into public.members (workspace_id, user_id, role, display_name)
  values (v_id, auth.uid(), 'owner', private.my_name());
  return v_id;
end
$$;

create function public.delete_workspace(p_workspace uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_owner(p_workspace);
  delete from public.workspaces where id = p_workspace;
end
$$;

create function public.create_invitation(
  p_workspace uuid, p_token_hash text, p_role text, p_days integer, p_uses integer
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  perform private.require_owner(p_workspace);
  if p_token_hash !~ '^[0-9a-f]{64}$' or p_days not between 1 and 30 or p_uses not between 1 and 100
  then
    raise exception 'invalid_input';
  end if;
  insert into public.invitations (workspace_id, token_hash, role, uses_left, expires_at)
  values (p_workspace, decode(p_token_hash, 'hex'), p_role, p_uses, now() + make_interval(days => p_days))
  returning id into v_id;
  return v_id;
end
$$;

create function public.revoke_invitation(p_invitation uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_owner(
    (select workspace_id from public.invitations where id = p_invitation)
  );
  delete from public.invitations where id = p_invitation;
end
$$;

/** What the caller would join, and as whom, so that they can decide. */
create function public.preview_invitation(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_result jsonb;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  select jsonb_build_object('workspace', w.name, 'role', i.role, 'name', private.my_name())
  into v_result
  from public.invitations i join public.workspaces w on w.id = i.workspace_id
  where i.token_hash = sha256(convert_to(p_token, 'UTF8')) and i.expires_at > now()
    and i.uses_left > 0;
  if v_result is null then raise exception 'invalid_invitation'; end if;
  return v_result;
end
$$;

create function public.accept_invitation(p_token text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_invitation public.invitations;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  -- The lock makes people who accept at the same moment count one after the other.
  select * into v_invitation from public.invitations
  where token_hash = sha256(convert_to(p_token, 'UTF8')) and expires_at > now() and uses_left > 0
  for update;
  -- One message for every reason, so that nothing can be learned by guessing.
  if not found then raise exception 'invalid_invitation'; end if;
  if private.role_in(v_invitation.workspace_id) is null then
    insert into public.members (workspace_id, user_id, role, display_name)
    values (v_invitation.workspace_id, auth.uid(), v_invitation.role, private.my_name());
    update public.invitations set uses_left = uses_left - 1 where id = v_invitation.id;
  end if;
  return v_invitation.workspace_id;
end
$$;

/** Fails if the workspace would be left without an owner. */
create function private.require_other_owner(p_workspace uuid, p_user uuid) returns void
language plpgsql set search_path = '' as $$
begin
  -- Without this lock, two owners could leave at the same moment.
  perform from public.workspaces where id = p_workspace for update;
  if not exists (
    select from public.members
    where workspace_id = p_workspace and role = 'owner' and user_id <> p_user
  ) then
    raise exception 'last_owner';
  end if;
end
$$;

/** Someone who was removed or demoted could otherwise use a link they know to come back. */
create function private.revoke_all_invitations(p_workspace uuid) returns void
language sql set search_path = '' as $$
  delete from public.invitations where workspace_id = p_workspace
$$;

create function public.set_member_role(p_workspace uuid, p_user uuid, p_role text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_before text;
begin
  perform private.require_owner(p_workspace);
  select role into v_before from public.members
  where workspace_id = p_workspace and user_id = p_user for update;
  if v_before = 'owner' and p_role <> 'owner' or v_before = 'member' and p_role = 'viewer' then
    perform private.revoke_all_invitations(p_workspace);
  end if;
  if p_role <> 'owner' then perform private.require_other_owner(p_workspace, p_user); end if;
  update public.members set role = p_role where workspace_id = p_workspace and user_id = p_user;
end
$$;

/** Owners can remove anyone, everyone can leave. Leaving also withdraws what the person shared. */
create function public.remove_member(p_workspace uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_projects uuid[];
  v_role text;
begin
  if p_user is distinct from auth.uid() then
    perform private.require_owner(p_workspace);
  end if;
  -- Waits until everything this person is sharing at the moment has arrived.
  select role into v_role from public.members
  where workspace_id = p_workspace and user_id = p_user for update;
  if p_user <> auth.uid() or v_role = 'owner' then
    perform private.revoke_all_invitations(p_workspace);
  end if;
  perform private.require_other_owner(p_workspace, p_user);
  v_projects := array(select id from public.projects where workspace_id = p_workspace);
  if p_user = auth.uid() then
    delete from public.shared_sessions where owner_id = p_user and project_id = any (v_projects);
    delete from public.shared_memories where owner_id = p_user and project_id = any (v_projects);
  end if;
  delete from public.activity where user_id = p_user and project_id = any (v_projects);
  delete from public.project_members where user_id = p_user and project_id = any (v_projects);
  delete from public.tasks
  where claimed_by = p_user and done_at is null and project_id = any (v_projects);
  delete from public.members where workspace_id = p_workspace and user_id = p_user;
end
$$;

-- Projects ----------------------------------------------------------------------------------------

/** Creates a project, or returns the existing one with the same Git remote. */
create function public.create_project(p_workspace uuid, p_name text, p_remote_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if private.role_in(p_workspace) is null or private.role_in(p_workspace) = 'viewer' then
    raise exception 'not_allowed';
  end if;
  if (select count(*) from public.projects where workspace_id = p_workspace) >= 200 then
    raise exception 'too_much';
  end if;
  insert into public.projects (workspace_id, name, remote_key)
  values (p_workspace, p_name, p_remote_key)
  on conflict (workspace_id, remote_key) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.projects
    where workspace_id = p_workspace and remote_key = p_remote_key;
    if private.project_role(v_id) is null then raise exception 'restricted_project'; end if;
  end if;
  return v_id;
end
$$;

create function public.delete_project(p_project uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if private.project_role(p_project) is distinct from 'owner' then
    raise exception 'not_allowed';
  end if;
  delete from public.projects where id = p_project;
end
$$;

/** Restricts a project to owners and the given people, or opens it to the workspace with null. */
create function public.set_project_access(p_project uuid, p_users uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_users uuid[];
begin
  p_users := array_remove(p_users, null);
  if private.project_role(p_project) is distinct from 'owner' then
    raise exception 'not_allowed';
  end if;
  update public.projects set restricted = p_users is not null, version = version + 1
  where id = p_project;
  delete from public.project_members where project_id = p_project;
  insert into public.project_members (project_id, user_id)
  select p.id, m.user_id
  from public.projects p join public.members m on m.workspace_id = p.workspace_id
  where p.id = p_project and m.user_id = any (p_users);
  -- People who lost access must not remain visible as active, or keep a task from the others.
  if p_users is null then return; end if;
  v_users := p_users || array(
    select m.user_id from public.projects p
    join public.members m on m.workspace_id = p.workspace_id
    where p.id = p_project and m.role = 'owner'
  );
  delete from public.activity where project_id = p_project and user_id <> all (v_users);
  delete from public.tasks
  where project_id = p_project and done_at is null and claimed_by <> all (v_users);
end
$$;

-- Tasks -------------------------------------------------------------------------------------------

/**
 * Claims a task, creating it if necessary, unless someone else holds it. Returns the task as it is
 * afterwards; the caller compares `claimed_by`. A single statement, so two people cannot both win.
 */
create function public.claim_task(
  p_project uuid, p_key text, p_title text, p_agent text, p_git_branch text
) returns setof public.tasks
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := lower(btrim(p_key));
begin
  perform private.hold_membership(p_project);
  if not private.can_write(p_project) then raise exception 'not_allowed'; end if;
  if (select count(*) from public.tasks where project_id = p_project) >= 2000
    and not exists (select from public.tasks where project_id = p_project and key = v_key)
  then
    raise exception 'too_much';
  end if;
  insert into public.tasks as t
    (project_id, key, title, claimed_by, agent, git_branch, claimed_at)
  values (p_project, v_key, p_title, auth.uid(), p_agent, p_git_branch, now())
  on conflict (project_id, key) do update set
    title = excluded.title, claimed_by = excluded.claimed_by, agent = excluded.agent,
    git_branch = excluded.git_branch, done_at = null,
    claimed_at = case when t.claimed_by = auth.uid() and t.done_at is null
                      then t.claimed_at else now() end
  where t.claimed_by is null or t.claimed_by = auth.uid() or t.done_at is not null;
  return query select * from public.tasks where project_id = p_project and key = v_key;
end
$$;

/** Ends a claim: done, or given up. Only its holder or a workspace owner can. */
create function public.release_task(p_project uuid, p_key text, p_done boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := lower(btrim(p_key));
begin
  if not private.can_write(p_project) then raise exception 'not_allowed'; end if;
  if p_done then
    update public.tasks set done_at = now()
    where project_id = p_project and key = v_key and done_at is null
      and (claimed_by = auth.uid() or private.project_role(p_project) = 'owner');
  else
    delete from public.tasks
    where project_id = p_project and key = v_key and done_at is null
      and (claimed_by = auth.uid() or private.project_role(p_project) = 'owner');
  end if;
  return found;
end
$$;

-- Shared content. These run with the caller's privileges, so Row Level Security applies. ------------

create function public.share_session(p_project uuid, p_session jsonb, p_messages jsonb) returns void
language plpgsql set search_path = '' as $$
declare
  v_id text := p_session ->> 'id';
  v_count integer;
begin
  if jsonb_array_length(p_messages) > 500 then raise exception 'invalid_input'; end if;
  perform private.hold_membership(p_project);
  insert into public.shared_sessions (project_id, id, agent_id, title, git_branch, updated_at)
  values (p_project, v_id, p_session ->> 'agent_id', p_session ->> 'title',
          p_session ->> 'git_branch', (p_session ->> 'updated_at')::timestamptz)
  on conflict (project_id, owner_id, id) do nothing;
  -- The lock numbers messages without gaps if two IDEs send at once.
  select messages into v_count from public.shared_sessions
  where project_id = p_project and owner_id = auth.uid() and id = v_id for update;

  insert into public.shared_messages (project_id, session_id, id, ordinal, role, body, sent_at)
  select p_project, v_id, m.item ->> 'id', v_count + row_number() over (order by m.position),
         m.item ->> 'role', m.item ->> 'body', (m.item ->> 'sent_at')::timestamptz
  from jsonb_array_elements(p_messages) with ordinality as m (item, position)
  where not exists (
    select from public.shared_messages e
    where e.project_id = p_project and e.owner_id = auth.uid() and e.session_id = v_id
      and e.id = m.item ->> 'id'
  )
  -- A conversation is cut off at the limit rather than refused.
  order by m.position limit 20000 - v_count;
  get diagnostics v_count = row_count;

  update public.shared_sessions set
    messages = messages + v_count,
    title = p_session ->> 'title',
    git_branch = p_session ->> 'git_branch',
    updated_at = (p_session ->> 'updated_at')::timestamptz
  where project_id = p_project and owner_id = auth.uid() and id = v_id;
end
$$;

create function public.share_memory(p_project uuid, p_memory jsonb, p_workspace_wide boolean)
returns void
language sql set search_path = '' as $$
  select private.hold_membership(p_project);
  insert into public.shared_memories
    (project_id, id, workspace_wide, kind, title, body, created_by, created_at)
  values (p_project, p_memory ->> 'id', p_workspace_wide, p_memory ->> 'kind',
          p_memory ->> 'title', p_memory ->> 'body', p_memory ->> 'created_by',
          (p_memory ->> 'created_at')::timestamptz)
  on conflict (project_id, owner_id, id) do update set workspace_wide = excluded.workspace_wide
$$;

/** Returns false if there was nothing to remove, or the caller may not remove it. */
create function public.unshare(p_project uuid, p_kind text, p_owner uuid, p_id text) returns boolean
language plpgsql set search_path = '' as $$
begin
  if p_kind = 'session' then
    delete from public.shared_sessions
    where project_id = p_project and owner_id = p_owner and id = p_id;
  else
    delete from public.shared_memories
    where project_id = p_project and owner_id = p_owner and id = p_id;
  end if;
  return found;
end
$$;

/** Tells the team what the caller is working on. With null for p_files, removes that again. */
create function public.report_activity(
  p_project uuid, p_agents text[], p_git_branch text, p_files text[]
) returns void
language plpgsql set search_path = '' as $$
begin
  if p_files is null then
    delete from public.activity where project_id = p_project and user_id = auth.uid();
    return;
  end if;
  insert into public.activity (project_id, agents, git_branch, files)
  values (p_project, p_agents, p_git_branch, p_files)
  on conflict (project_id, user_id) do update set
    agents = excluded.agents, git_branch = excluded.git_branch, files = excluded.files;
end
$$;

-- Reading. Also with the caller's privileges. --------------------------------------------------------

/** The caller's workspaces, with what they may see of them. */
create function public.list_workspaces() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', w.id,
    'name', w.name,
    'role', private.role_in(w.id),
    'members', (
      select jsonb_agg(jsonb_build_object(
        'user_id', m.user_id, 'name', m.display_name, 'role', m.role
      ) order by m.joined_at, m.user_id)
      from public.members m where m.workspace_id = w.id
    ),
    'projects', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'remote_key', p.remote_key,
        'access', case when p.restricted then (
          select coalesce(jsonb_agg(pm.user_id), '[]')
          from public.project_members pm where pm.project_id = p.id
        ) end
      ) order by p.name, p.id), '[]')
      from public.projects p where p.workspace_id = w.id
    ),
    'invitations', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', i.id, 'role', i.role, 'uses_left', i.uses_left, 'expires_at', i.expires_at
      ) order by i.expires_at), '[]')
      from public.invitations i
      where i.workspace_id = w.id and i.expires_at > now() and i.uses_left > 0
    )
  ) order by w.name, w.id), '[]')
  from public.workspaces w
$$;

/**
 * State of one project. `content` is null if nothing changed since `p_version`. The result itself is
 * null if the caller has no access, which tells the client to delete its copy.
 */
create function public.pull(p_project uuid, p_version text) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_role text := private.project_role(p_project);
  v_project public.projects;
  v_version text;
begin
  if v_role is null then return null; end if;
  select * into v_project from public.projects where id = p_project;
  select v_project.version || '.' || w.version into v_version
  from public.workspaces w where w.id = v_project.workspace_id;

  return jsonb_build_object(
    'role', v_role,
    'version', v_version,
    'activity', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'user_id', a.user_id, 'agents', a.agents, 'git_branch', a.git_branch, 'files', a.files,
        'seen_at', a.seen_at
      )), '[]')
      from public.activity a
      where a.project_id = p_project and a.seen_at > now() - interval '7 days'
    ),
    'content', case when v_version is distinct from p_version then jsonb_build_object(
      'members', (
        select jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', m.display_name))
        from public.members m where m.workspace_id = v_project.workspace_id
      ),
      'sessions', (
        select coalesce(jsonb_agg(s), '[]') from (
          select owner_id, id, agent_id, title, git_branch, updated_at, messages, shared_at
          from public.shared_sessions where project_id = p_project
          order by updated_at desc nulls last limit 500
        ) s
      ),
      'memories', (
        select coalesce(jsonb_agg(s), '[]') from (
          select m.owner_id, m.id, m.kind, m.title, m.body, m.created_by, m.created_at,
                 m.workspace_wide, m.project_id
          from public.shared_memories m
          where m.project_id = p_project or (m.workspace_wide
            and private.workspace_role_of(m.project_id) is not null
            and m.project_id in (select private.projects_of(v_project.workspace_id)))
          order by m.created_at desc limit 1000
        ) s
      ),
      'tasks', (
        select coalesce(jsonb_agg(s), '[]') from (
          select key, title, claimed_by, agent, git_branch, claimed_at, done_at
          from public.tasks where project_id = p_project
          order by coalesce(done_at, claimed_at) desc limit 500
        ) s
      )
    ) end
  );
end
$$;

/** Ids of all projects of a workspace the caller belongs to, including restricted ones. */
create function private.projects_of(p_workspace uuid) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select id from public.projects
  where workspace_id = p_workspace and private.role_in(p_workspace) is not null
$$;

create function public.read_messages(p_project uuid, p_owner uuid, p_session text, p_after integer)
returns table (id text, ordinal integer, role text, body text, sent_at timestamptz)
language sql stable set search_path = '' as $$
  select id, ordinal, role, body, sent_at from public.shared_messages
  where project_id = p_project and owner_id = p_owner and session_id = p_session
    and ordinal > p_after
  order by ordinal limit 200
$$;

-- Privileges ----------------------------------------------------------------------------------------
-- Supabase may grant everything in `public` to `anon` and `authenticated` by default, and Postgres
-- lets everyone execute functions. Start from nothing. Only objects created above are named here, in
-- case the database is used for something else too.

revoke all on private.removals from public, anon, authenticated;
revoke all on
  public.workspaces, public.members, public.projects, public.project_members, public.invitations,
  public.shared_sessions, public.shared_messages, public.shared_memories, public.tasks,
  public.activity
from public, anon, authenticated;

grant select on
  public.workspaces, public.members, public.projects, public.project_members,
  public.shared_sessions, public.shared_messages, public.shared_memories, public.tasks,
  public.activity
to authenticated;
-- Everything except token_hash.
grant select (id, workspace_id, role, uses_left, expires_at, created_at)
  on public.invitations to authenticated;

grant insert, delete on public.shared_sessions, public.shared_memories to authenticated;
grant insert (project_id, agents, git_branch, files), update (agents, git_branch, files), delete
  on public.activity to authenticated;
grant insert on public.shared_messages to authenticated;
grant update (title, git_branch, updated_at, messages) on public.shared_sessions to authenticated;
grant update (workspace_wide) on public.shared_memories to authenticated;

revoke execute on all functions in schema private from public, anon;
grant execute on function
  private.role_in(uuid), private.project_role(uuid), private.can_write(uuid),
  private.workspace_role_of(uuid), private.projects_of(uuid), private.my_workspaces(),
  private.hold_membership(uuid), private.valid_texts(text[], integer, integer)
to authenticated;

do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in (
      'create_workspace', 'delete_workspace', 'create_invitation', 'revoke_invitation',
      'preview_invitation', 'accept_invitation', 'set_member_role', 'remove_member', 'create_project', 'delete_project',
      'set_project_access', 'claim_task', 'release_task', 'share_session', 'share_memory',
      'unshare', 'report_activity', 'list_workspaces', 'pull', 'read_messages'
    )
  loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$$;
