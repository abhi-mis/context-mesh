import {
  TeamActivitySchema,
  TeamMemberSchema,
  TeamMemorySchema,
  TeamMessageSchema,
  TeamRoleSchema,
  TeamSessionSchema,
  TeamTaskSchema,
  type Memory,
  type TaskAction,
  type TeamRole,
} from '@contextmesh/contracts';
import type { WorkingActivity } from './types.js';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { TeamServer } from './invitation.js';

/** A problem whose message is safe to show and, where possible, says what to do. */
export class TeamError extends Error {
  override readonly name = 'TeamError';

  constructor(
    message: string,
    readonly reason: 'unreachable' | 'removed' | 'other' = 'other',
  ) {
    super(message);
  }
}

/** Where the login is kept, such as the IDE's secret storage. */
export interface SecretStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface TeamUser {
  readonly id: string;
  readonly name: string;
}

const WorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: TeamRoleSchema,
  members: z.array(TeamMemberSchema.extend({ role: TeamRoleSchema })),
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      remote_key: z.string().nullable(),
      /** Ids of the people who can see it besides owners. Null means the whole workspace. */
      access: z.array(z.string()).nullable(),
    }),
  ),
  invitations: z.array(
    z.object({
      id: z.string(),
      role: TeamRoleSchema,
      uses_left: z.number(),
      expires_at: z.string(),
    }),
  ),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

/**
 * Leaves out items it does not understand instead of failing. Otherwise one bad item of one member
 * would keep everyone from receiving anything.
 */
const lenient = <T>(item: z.ZodType<T>) =>
  z.array(z.unknown()).transform((items) =>
    items.flatMap((value) => {
      const parsed = item.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    }),
  );

/** The most the server returns of each, as in its function `pull`. */
export const PULL_LIMITS = { session: 500, memory: 1000 } as const;

const PullSchema = z
  .object({
    role: TeamRoleSchema,
    version: z.string(),
    activity: lenient(TeamActivitySchema),
    content: z
      .object({
        members: lenient(TeamMemberSchema),
        sessions: lenient(TeamSessionSchema),
        memories: lenient(TeamMemorySchema),
        tasks: lenient(TeamTaskSchema),
      })
      .nullable(),
  })
  .nullable();
export type Pull = z.infer<typeof PullSchema>;

const PreviewSchema = z.object({ workspace: z.string(), role: TeamRoleSchema, name: z.string() });
export type InvitationPreview = z.infer<typeof PreviewSchema>;

const None = z.unknown().transform(() => undefined);

const NOT_ALLOWED = 'You do not have permission to do this in the workspace.';
/** Errors raised by the database functions. */
const PROBLEMS: Readonly<Record<string, string>> = {
  not_allowed: NOT_ALLOWED,
  invalid_invitation: 'This invitation is not valid any more. Ask for a new one.',
  invalid_input: 'The team server did not accept this input.',
  too_much: 'The limit of what the team server stores for this is reached.',
  last_owner: 'A workspace needs an owner. Make someone else an owner first, or delete it.',
  restricted_project: 'This project exists in the workspace, but you have no access to it.',
};

const TIMEOUT_MS = 20_000;

function connect(server: TeamServer, secrets: SecretStore, fetch?: typeof globalThis.fetch) {
  return createClient(server.url, server.key, {
    auth: {
      flowType: 'pkce',
      storage: secrets,
      storageKey: `contextmesh.login.${server.url}`,
      persistSession: true,
      // Checked before each request instead, so that no timer outlives the window.
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    ...(fetch && { global: { fetch } }),
  });
}

/** Everything ContextMesh sends to or reads from a team server goes through this class. */
export class TeamApi {
  readonly #client: ReturnType<typeof connect>;

  constructor(
    readonly server: TeamServer,
    secrets: SecretStore,
    fetch?: typeof globalThis.fetch,
  ) {
    this.#client = connect(server, secrets, fetch);
  }

  // --- Login ------------------------------------------------------------------

  /** Returns the address to open in the browser. It leads back to `returnTo` with a code. */
  async startSignIn(returnTo: string): Promise<string> {
    const { data, error } = await this.#client.auth.signInWithOAuth({
      provider: 'github',
      options: { redirectTo: returnTo, skipBrowserRedirect: true },
    });
    if (error) throw new TeamError('Signing in could not be started.');
    return data.url;
  }

  /** The code is useless without the verifier that `startSignIn` stored on this computer. */
  async finishSignIn(code: string): Promise<void> {
    const { error } = await this.#client.auth.exchangeCodeForSession(code);
    if (error) throw new TeamError('Signing in did not work. Please try again.');
  }

  async signOut(): Promise<void> {
    // The local login is removed even if the server cannot be reached.
    await this.#client.auth.signOut({ scope: 'local' });
  }

  async user(): Promise<TeamUser | null> {
    const { data, error } = await this.#client.auth.getSession();
    if (error) {
      if (error.name === 'AuthRetryableFetchError') throw unreachable();
      return null;
    }
    const user = data.session?.user;
    if (!user) return null;
    const { user_name: login, name } = user.user_metadata as Record<string, unknown>;
    const label = [login, name].find(
      (value): value is string => typeof value === 'string' && value.trim() !== '',
    );
    return { id: user.id, name: (label ?? 'Unnamed').slice(0, 80) };
  }

  // --- Workspaces -----------------------------------------------------------------

  listWorkspaces(): Promise<Workspace[]> {
    return this.#call('list_workspaces', {}, z.array(WorkspaceSchema));
  }

  createWorkspace(name: string): Promise<string> {
    return this.#call('create_workspace', { p_name: name }, z.string());
  }

  deleteWorkspace(id: string): Promise<void> {
    return this.#call('delete_workspace', { p_workspace: id }, None);
  }

  async createInvitation(
    workspaceId: string,
    input: { hash: string; role: 'member' | 'viewer'; days: number; uses: number },
  ): Promise<void> {
    await this.#call(
      'create_invitation',
      {
        p_workspace: workspaceId,
        p_token_hash: input.hash,
        p_role: input.role,
        p_days: input.days,
        p_uses: input.uses,
      },
      z.string(),
    );
  }

  revokeInvitation(id: string): Promise<void> {
    return this.#call('revoke_invitation', { p_invitation: id }, None);
  }

  /** What the user would join, and the name the team would see. */
  previewInvitation(token: string): Promise<InvitationPreview> {
    return this.#call('preview_invitation', { p_token: token }, PreviewSchema);
  }

  acceptInvitation(token: string): Promise<string> {
    return this.#call('accept_invitation', { p_token: token }, z.string());
  }

  setRole(workspaceId: string, userId: string, role: TeamRole): Promise<void> {
    return this.#call(
      'set_member_role',
      { p_workspace: workspaceId, p_user: userId, p_role: role },
      None,
    );
  }

  removeMember(workspaceId: string, userId: string): Promise<void> {
    return this.#call('remove_member', { p_workspace: workspaceId, p_user: userId }, None);
  }

  createProject(workspaceId: string, name: string, remoteKey: string | null): Promise<string> {
    return this.#call(
      'create_project',
      { p_workspace: workspaceId, p_name: name, p_remote_key: remoteKey },
      z.string(),
    );
  }

  setProjectAccess(projectId: string, userIds: readonly string[] | null): Promise<void> {
    return this.#call('set_project_access', { p_project: projectId, p_users: userIds }, None);
  }

  // --- Project content --------------------------------------------------------------

  /** Null if the user has no access to the project any more. */
  pull(projectId: string, version: string | null): Promise<Pull> {
    return this.#call('pull', { p_project: projectId, p_version: version }, PullSchema);
  }

  readMessages(projectId: string, ownerId: string, sessionId: string, after: number) {
    return this.#call(
      'read_messages',
      { p_project: projectId, p_owner: ownerId, p_session: sessionId, p_after: after },
      z.array(TeamMessageSchema),
    );
  }

  shareSession(projectId: string, session: object, messages: readonly object[]): Promise<void> {
    return this.#call(
      'share_session',
      { p_project: projectId, p_session: session, p_messages: messages },
      None,
    );
  }

  shareMemory(projectId: string, memory: Memory, workspaceWide: boolean): Promise<void> {
    return this.#call(
      'share_memory',
      {
        p_project: projectId,
        p_memory: {
          id: memory.id,
          kind: memory.kind,
          title: memory.title,
          body: memory.body,
          created_by: memory.createdBy,
          created_at: memory.createdAt,
        },
        p_workspace_wide: workspaceWide,
      },
      None,
    );
  }

  /** False if there was nothing to remove, or the user may not remove it. */
  unshare(
    projectId: string,
    kind: 'session' | 'memory',
    ownerId: string,
    id: string,
  ): Promise<boolean> {
    return this.#call(
      'unshare',
      { p_project: projectId, p_kind: kind, p_owner: ownerId, p_id: id },
      z.boolean(),
    );
  }

  /** Null removes the user's activity from the server. */
  reportActivity(projectId: string, activity: WorkingActivity | null): Promise<void> {
    return this.#call(
      'report_activity',
      {
        p_project: projectId,
        p_agents: activity?.agents ?? [],
        p_git_branch: activity?.branch ?? null,
        p_files: activity?.files ?? null,
      },
      None,
    );
  }

  /** Returns the task as it is afterwards, whoever holds it. */
  async claimTask(projectId: string, action: Extract<TaskAction, { type: 'claim' }>) {
    const [task] = await this.#call(
      'claim_task',
      {
        p_project: projectId,
        p_key: action.key,
        p_title: action.title,
        p_agent: action.agent,
        p_git_branch: action.gitBranch,
      },
      z.array(TeamTaskSchema),
    );
    if (!task) throw new TeamError('The team server gave an unexpected answer.');
    return task;
  }

  releaseTask(projectId: string, key: string, done: boolean): Promise<boolean> {
    return this.#call(
      'release_task',
      { p_project: projectId, p_key: key, p_done: done },
      z.boolean(),
    );
  }

  async #call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    let response;
    try {
      response = await this.#client.rpc(name, args).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    } catch {
      throw unreachable();
    }
    const { data, error, status } = response as {
      data: unknown;
      error: { message: string; code: string } | null;
      status: number;
    };
    if (error) {
      if (error.message === 'removed_by_owner') throw removed();
      const known = PROBLEMS[error.message];
      if (known !== undefined) throw new TeamError(known);
      if (status === 0) throw unreachable();
      if (status === 401) throw new TeamError('Your login has expired. Sign in again.');
      if (error.code === '42501') throw new TeamError(NOT_ALLOWED);
      if (error.code === 'PGRST202') {
        throw new TeamError('The team server is not set up for this version of ContextMesh.');
      }
      // The original message can quote values, so only its code is passed on.
      throw new TeamError(`The team server reported a problem (${error.code || status}).`);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new TeamError('The team server gave an unexpected answer.');
    return parsed.data;
  }
}

function unreachable(): TeamError {
  return new TeamError('The team server could not be reached.', 'unreachable');
}

export function removed(): TeamError {
  return new TeamError(
    'Something you shared was removed from the team server. It is private again.',
    'removed',
  );
}
