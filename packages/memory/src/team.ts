import {
  SCHEMA_VERSION,
  type TaskAction,
  type TaskOutcome,
  type TeamMemory,
  type TeamSession,
} from '@contextmesh/contracts';
import type { ContextStore, MatchMode, TeamLink } from '@contextmesh/storage';
import { clip, toPage } from './format.js';
import type { AuthoredMemory, ConversationHit, HistoryPage, SessionSummary } from './index.js';

export interface TeammateActivity {
  readonly name: string;
  readonly isUser: boolean;
  /** Seen within the last few minutes, as far as the local copy knows. */
  readonly active: boolean;
  readonly seenAt: string;
  readonly agents: readonly string[];
  readonly gitBranch: string | null;
  readonly changedFiles: readonly string[];
}

export interface TaskSummary {
  readonly key: string;
  readonly title: string;
  readonly holder: string | null;
  readonly heldByUser: boolean;
  readonly agent: string | null;
  readonly gitBranch: string | null;
  readonly claimedAt: string | null;
  readonly doneAt: string | null;
}

export interface FileConflict {
  readonly name: string;
  readonly gitBranch: string | null;
  readonly seenAt: string;
  readonly files: readonly string[];
}

const ACTIVE_MS = 5 * 60_000;
/** Changes someone reported longer ago say little about what they are doing now. */
const CONFLICT_MS = 2 * 86_400_000;
const STALE_MS = 2 * 60_000;
const POLL_MS = 100;
const PICK_UP_MS = 5000;
const FINISH_MS = 25_000;

/** Ids of teammates' items name their owner, so they cannot be confused with local ids. */
export function teamId(ownerId: string, id: string): string {
  return `t_${ownerId}_${id}`;
}

export function parseTeamId(
  value: string,
): { readonly ownerId: string; readonly id: string } | null {
  const match = /^t_([0-9a-f-]{36})_(.+)$/.exec(value);
  return match?.[1] && match[2] ? { ownerId: match[1], id: match[2] } : null;
}

/**
 * The local copy of what teammates shared with one project. It never uses the network: the IDE
 * extension keeps the copy current, and carries out the requests made here.
 */
export class TeamView {
  readonly #names: ReadonlyMap<string, string>;

  constructor(
    private readonly store: ContextStore,
    readonly link: TeamLink,
  ) {
    this.#names = new Map(store.team.members(link.remoteId).map((m) => [m.user_id, m.name]));
  }

  /** When the copy was last updated, and a warning if that is not recent. */
  freshness(now = Date.now()) {
    const { syncedAt } = this.link;
    const stale = syncedAt === null || now - Date.parse(syncedAt) > STALE_MS;
    return {
      asOf: syncedAt,
      ...(stale && {
        warning:
          'This may be out of date. It is updated only while an IDE with ContextMesh is open in ' +
          'this project, signed in and online.',
      }),
    };
  }

  activity(now = Date.now()): TeammateActivity[] {
    return this.store.team
      .activity(this.link.remoteId)
      .map((a) => ({
        name: this.#name(a.user_id),
        isUser: a.user_id === this.link.userId,
        active: now - Date.parse(a.seen_at) < ACTIVE_MS,
        seenAt: a.seen_at,
        agents: a.agents,
        gitBranch: a.git_branch,
        changedFiles: a.files,
      }))
      .sort((a, b) => b.seenAt.localeCompare(a.seenAt));
  }

  tasks({ includeDone = false } = {}): TaskSummary[] {
    return this.store.team
      .tasks(this.link.remoteId)
      .filter((task) => includeDone || task.done_at === null)
      .map((task) => ({
        key: task.key,
        title: task.title,
        holder: task.claimed_by === null ? null : this.#name(task.claimed_by),
        heldByUser: task.claimed_by === this.link.userId,
        agent: task.agent,
        gitBranch: task.git_branch,
        claimedAt: task.claimed_at,
        doneAt: task.done_at,
      }));
  }

  /** Teammates who recently reported changes in any of these files (relative to the repository). */
  conflicts(files: readonly string[], now = Date.now()): FileConflict[] {
    const wanted = new Set(files.map((file) => file.toLowerCase()));
    return this.activity(now).flatMap(({ isUser, name, gitBranch, seenAt, changedFiles }) => {
      if (isUser || now - Date.parse(seenAt) > CONFLICT_MS) return [];
      const shared = changedFiles.filter((file) => wanted.has(file.toLowerCase()));
      return shared.length === 0 ? [] : [{ name, gitBranch, seenAt, files: shared }];
    });
  }

  sessions(): SessionSummary[] {
    return this.store.team.sessions(this.link.remoteId).map((s) => this.#summarize(s));
  }

  memories(): AuthoredMemory[] {
    return this.store.team.memories(this.link.remoteId).map((m) => this.#toMemory(m));
  }

  /** The latest handoff shared in this project. Those of other projects are not about this work. */
  latestHandoff(): AuthoredMemory | null {
    const [latest] = this.store.team
      .memories(this.link.remoteId)
      .filter((m) => m.kind === 'handoff' && m.project_id === this.link.remoteId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest ? this.#toMemory(latest) : null;
  }

  /** Owners may remove everything that was shared, and everyone what they shared themselves. */
  canRemove(id: string): boolean {
    const target = parseTeamId(id);
    return target !== null && (this.link.role === 'owner' || target.ownerId === this.link.userId);
  }

  history(sessionId: string, offset: number, limit: number): HistoryPage | null {
    const target = parseTeamId(sessionId);
    const session = this.sessions().find((s) => s.sessionId === sessionId);
    if (!target || !session) return null;
    const messages = this.store.team
      .messages(this.link.remoteId, target.ownerId, target.id)
      .map(({ role, sentAt, text }) => ({ role, timestamp: sentAt, text }));
    return toPage(session, messages, offset, limit);
  }

  searchMemories(query: string, limit: number, mode: MatchMode): AuthoredMemory[] {
    return this.store.team
      .searchMemories(this.link.remoteId, query, limit, mode)
      .map((m) => this.#toMemory(m));
  }

  searchMessages(query: string, limit: number, mode: MatchMode): ConversationHit[] {
    return this.store.team
      .searchMessages(this.link.remoteId, query, limit, mode)
      .map(({ session, role, sentAt, text }) => ({
        sessionId: teamId(session.owner_id, session.id),
        sessionTitle: session.title,
        agent: session.agent_id,
        type: role === 'user' ? ('message.user' as const) : ('message.assistant' as const),
        timestamp: sentAt,
        text: excerptAround(text, query),
        author: this.#name(session.owner_id),
      }));
  }

  /** Asks an open IDE to do this on the server, and waits for the answer. */
  async request(action: TaskAction): Promise<TaskOutcome> {
    const { team } = this.store;
    const id = team.request(this.link.projectId, action);
    const started = Date.now();
    for (;;) {
      await new Promise((done) => setTimeout(done, POLL_MS));
      const outcome = team.requestOutcome(id);
      if (outcome) return outcome;
      const waited = Date.now() - started;
      if (waited > PICK_UP_MS && team.cancelRequest(id)) {
        return {
          ok: false,
          message:
            'Nothing was changed: no IDE with ContextMesh is open in this project. Ask the user to ' +
            'open one and sign in under Team.',
        };
      }
      if (waited > FINISH_MS) {
        return {
          ok: false,
          message: 'The team server is slow. Check with get_active_tasks whether it worked.',
        };
      }
    }
  }

  #name(userId: string): string {
    return this.#names.get(userId) ?? 'a former member';
  }

  #summarize(session: TeamSession): SessionSummary {
    return {
      sessionId: teamId(session.owner_id, session.id),
      agent: session.agent_id,
      title: session.title,
      gitBranch: session.git_branch,
      updatedAt: session.updated_at,
      messages: session.messages,
      lastAssistantMessage: null,
      author: this.#name(session.owner_id),
    };
  }

  #toMemory(memory: TeamMemory): AuthoredMemory {
    return {
      schemaVersion: SCHEMA_VERSION,
      id: teamId(memory.owner_id, memory.id),
      projectId: this.link.projectId,
      kind: memory.kind,
      title: memory.title,
      body: memory.body,
      createdBy: memory.created_by,
      createdAt: memory.created_at,
      ownership: { ownerId: memory.owner_id, visibility: 'workspace' },
      author: this.#name(memory.owner_id),
    };
  }
}

/** Long messages are cut to the part around the first matching word. */
function excerptAround(text: string, query: string): string {
  const lower = text.toLowerCase();
  const positions = query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => (term === '' ? -1 : lower.indexOf(term)))
    .filter((position) => position >= 0);
  const start = Math.max(0, Math.min(...positions, text.length) - 100);
  return positions.length === 0 || start === 0
    ? clip(text, 600)
    : `…${clip(text.slice(start), 600)}`;
}
