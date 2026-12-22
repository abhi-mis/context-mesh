import type {
  AuthoredMemory,
  ConversationHit,
  HistoryPage,
  SessionSummary,
  TaskSummary,
  TeammateActivity,
} from '@contextmesh/memory';
import { z } from 'zod';

/**
 * Messages between the webview and the extension. The webview displays untrusted conversation
 * text, so the extension validates every request and asks the user itself before anything
 * destructive or anything that changes a file.
 */
const text = z.string().trim().min(1);
const session = z.object({ agentId: text, nativeSessionId: text });

export const SAVABLE_KINDS = [
  'decision',
  'fact',
  'convention',
  'bug-resolution',
  'failed-approach',
  'task',
] as const;

export const RequestSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('overview') }),
  z.object({ method: z.literal('timeline') }),
  z.object({
    method: z.literal('conversation'),
    sessionId: text,
    offset: z.number().int().nonnegative(),
  }),
  z.object({ method: z.literal('openConversation'), sessionId: text, title: z.string() }),
  z.object({ method: z.literal('search'), query: text.max(500) }),
  z.object({ method: z.literal('memories') }),
  z.object({
    method: z.literal('saveMemory'),
    kind: z.enum(SAVABLE_KINDS),
    title: text.max(200),
    body: text.max(10_000),
  }),
  z.object({ method: z.literal('deleteMemory'), id: text }),
  z.object({ method: z.literal('available') }),
  /** Reads file paths inside conversations whose agent does not record a project. */
  z.object({ method: z.literal('locate') }),
  z.object({ method: z.literal('import'), sessions: z.array(session).min(1).max(1000).readonly() }),
  z.object({ method: z.literal('deleteSession'), sessionId: text }),
  z.object({ method: z.literal('sync') }),
  z.object({ method: z.literal('connect'), agentId: text }),
  z.object({ method: z.literal('disconnect'), agentId: text }),
  z.object({ method: z.literal('rename'), name: text.max(100) }),
  z.object({ method: z.literal('merge'), projectId: text }),
  z.object({ method: z.literal('deleteProject') }),
  z.object({ method: z.literal('selectFolder') }),
  z.object({
    method: z.literal('configure'),
    options: z
      .object({
        autoSync: z.boolean(),
        storeToolOutput: z.boolean(),
        retentionDays: z.number().int().min(0).max(36_500),
      })
      .partial(),
  }),

  z.object({ method: z.literal('team') }),
  z.object({ method: z.literal('teamSetServer'), url: text.max(500), key: text.max(2000) }),
  z.object({ method: z.literal('teamForgetServer') }),
  z.object({ method: z.literal('teamCheckServer') }),
  /** Opens a fixed page, and puts what is needed there on the clipboard. */
  z.object({
    method: z.literal('teamSetupStep'),
    step: z.enum([
      'project',
      'database',
      'github-app',
      'provider',
      'redirects',
      'copy-redirect-vscode',
      'copy-redirect-antigravity',
    ]),
  }),
  z.object({ method: z.literal('teamSignIn') }),
  z.object({ method: z.literal('teamSignOut') }),
  z.object({ method: z.literal('teamCreateWorkspace'), name: text.max(100) }),
  z.object({ method: z.literal('teamJoin'), link: text.max(5000) }),
  z.object({ method: z.literal('teamLeave'), workspaceId: text }),
  z.object({ method: z.literal('teamDeleteWorkspace'), workspaceId: text }),
  /** Without a project, creates one. */
  z.object({
    method: z.literal('teamLink'),
    workspaceId: text,
    projectId: text.nullable(),
  }),
  z.object({ method: z.literal('teamUnlink') }),
  /** The link is put on the clipboard. */
  z.object({
    method: z.literal('teamInvite'),
    workspaceId: text,
    role: z.enum(['member', 'viewer']),
  }),
  z.object({ method: z.literal('teamRevoke'), invitationId: text }),
  z.object({
    method: z.literal('teamSetRole'),
    workspaceId: text,
    userId: text,
    role: z.enum(['owner', 'member', 'viewer']),
  }),
  z.object({ method: z.literal('teamRemoveMember'), workspaceId: text, userId: text }),
  z.object({
    method: z.literal('teamSetAccess'),
    projectId: text,
    /** Null opens the project to the whole workspace. */
    userIds: z.array(text).max(1000).readonly().nullable(),
  }),
  z.object({ method: z.literal('teamShareActivity'), share: z.boolean() }),
  z.object({
    method: z.literal('teamTask'),
    action: z.enum(['claim', 'release', 'done']),
    key: text.max(100),
    title: z.string().trim().max(300),
  }),
  z.object({ method: z.literal('shareSession'), sessionId: text, share: z.boolean() }),
  z.object({
    method: z.literal('shareMemory'),
    id: text,
    scope: z.enum(['project', 'workspace']).nullable(),
  }),
  /** Removes something from the team server: anything for owners, one's own things for others. */
  z.object({
    method: z.literal('teamRemoveItem'),
    kind: z.enum(['session', 'memory']),
    id: text,
  }),
]);
export type Request = z.infer<typeof RequestSchema>;
export type Method = Request['method'];

export const EnvelopeSchema = z.object({ id: z.number().int(), request: RequestSchema });

export interface Options {
  readonly autoSync: boolean;
  readonly storeToolOutput: boolean;
  /** 0 keeps everything. */
  readonly retentionDays: number;
}

/** `foreign`: an entry exists that ContextMesh did not write and will not change. */
export type ConnectionState = 'connected' | 'outdated' | 'foreign' | 'none' | 'unreadable';

export interface AgentStatus {
  readonly agentId: string;
  readonly name: string;
  readonly detected: boolean;
  readonly version: string | null;
  readonly connection: ConnectionState;
  readonly configFile: string;
}

export interface Overview {
  readonly folder: string;
  readonly folders: number;
  readonly project: { readonly id: string; readonly name: string };
  readonly agents: readonly AgentStatus[];
  readonly sessions: number;
  readonly memories: number;
  /** Data recorded for this folder under an identity it no longer has. */
  readonly mergeable: readonly {
    readonly id: string;
    readonly name: string;
    readonly sessions: number;
    readonly memories: number;
  }[];
  readonly options: Options;
  readonly databasePath: string;
  /** Whether conversations and memories can be shared. */
  readonly canShare: boolean;
}

export type Shared = 'project' | 'workspace' | null;
/**
 * `shared` is null for private memories and those of teammates. `canRemove`: it came from the team
 * server, and the user may remove it there for everyone.
 */
export type MemoryView = AuthoredMemory & { readonly shared: Shared; readonly canRemove: boolean };
export type SessionView = SessionSummary & { readonly shared: boolean };

export type TimelineEntry =
  | { readonly kind: 'session'; readonly at: string; readonly session: SessionView }
  | { readonly kind: 'handoff'; readonly at: string; readonly handoff: MemoryView };

export interface AvailableSession {
  readonly agentId: string;
  readonly nativeSessionId: string;
  readonly modifiedAt: string;
  readonly sizeBytes: number;
  readonly workspaceKnown: boolean;
}

export type TeamRole = 'owner' | 'member' | 'viewer';

export interface TeamWorkspace {
  readonly id: string;
  readonly name: string;
  readonly role: TeamRole;
  readonly members: readonly {
    readonly userId: string;
    readonly name: string;
    readonly role: TeamRole;
  }[];
  readonly projects: readonly {
    readonly id: string;
    readonly name: string;
    /** Has the same Git remote as the open folder. */
    readonly matches: boolean;
    readonly access: readonly string[] | null;
  }[];
  readonly invitations: readonly {
    readonly id: string;
    readonly role: TeamRole;
    readonly usesLeft: number;
    readonly expiresAt: string;
  }[];
}

export interface TeamStatus {
  /** Address of the team server, if one is set. */
  readonly server: string | null;
  /** What a server still needs. Null without a server, and once signed in. */
  readonly setup: {
    readonly problem: 'unreachable' | 'not-supabase' | 'wrong-key' | null;
    readonly database: boolean;
    readonly github: boolean;
    /** At supabase.com, so that its pages can be opened. */
    readonly hosted: boolean;
    readonly ready: boolean;
  } | null;
  readonly user: { readonly id: string; readonly name: string } | null;
  readonly workspaces: readonly TeamWorkspace[];
  readonly link: {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly role: TeamRole;
    readonly shareActivity: boolean;
    readonly syncedAt: string | null;
    readonly activity: readonly TeammateActivity[];
    readonly tasks: readonly TaskSummary[];
  } | null;
  /** Why the server could not be asked, or why the last sync failed. */
  readonly problem: string | null;
}

export interface ImportOutcome {
  readonly imported: number;
  readonly messages: number;
  readonly redactions: number;
  readonly errors: readonly string[];
}

export interface Results {
  overview: Overview | null;
  timeline: readonly TimelineEntry[];
  conversation:
    | (HistoryPage & {
        readonly shared: boolean;
        readonly canShare: boolean;
        /** It came from the team server, and the user may remove it there for everyone. */
        readonly canRemove: boolean;
      })
    | null;
  openConversation: null;
  search: {
    readonly memories: readonly MemoryView[];
    readonly conversations: readonly ConversationHit[];
  };
  memories: readonly MemoryView[];
  saveMemory: null;
  deleteMemory: null;
  available: readonly AvailableSession[];
  locate: readonly string[];
  import: ImportOutcome | null;
  deleteSession: null;
  sync: null;
  connect: null;
  disconnect: null;
  rename: null;
  merge: null;
  deleteProject: null;
  selectFolder: null;
  configure: null;
  team: TeamStatus;
  teamSetServer: null;
  teamForgetServer: null;
  teamCheckServer: null;
  teamSetupStep: null;
  teamSignIn: null;
  teamSignOut: null;
  teamCreateWorkspace: null;
  teamJoin: null;
  teamLeave: null;
  teamDeleteWorkspace: null;
  teamLink: null;
  teamUnlink: null;
  /** False if the user declined. */
  teamInvite: boolean;
  teamRevoke: null;
  teamSetRole: null;
  teamRemoveMember: null;
  teamSetAccess: null;
  teamShareActivity: null;
  teamTask: null;
  shareSession: null;
  shareMemory: null;
  teamRemoveItem: null;
}

export type Reply =
  | { readonly id: number; readonly ok: true; readonly result: Results[Method] }
  | { readonly id: number; readonly ok: false; readonly error: string }
  /** Something changed; views should reload. */
  | { readonly event: 'changed' };
