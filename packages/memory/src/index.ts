import {
  LOCAL_PRIVATE,
  SCHEMA_VERSION,
  deterministicId,
  type AgentEventType,
  type ConversationMessage,
  type Memory,
  type MemoryKind,
  type Project,
  type Session,
} from '@contextmesh/contracts';
import type { Redactor } from '@contextmesh/security';
import type { ContextStore, MatchMode, SearchHit } from '@contextmesh/storage';
import { EXCERPT, clip, toPage } from './format.js';
import { TeamView, parseTeamId } from './team.js';

export * from './team.js';

/** Who shared it, or null if it is the user's own. */
export interface Authored {
  readonly author: string | null;
}
export type AuthoredMemory = Memory & Authored;

export interface MemoryInput {
  readonly kind: Exclude<MemoryKind, 'handoff'>;
  readonly title: string;
  readonly body: string;
  readonly createdBy: string;
}

export interface HandoffInput {
  readonly title: string;
  readonly summary: string;
  readonly nextSteps: readonly string[];
  readonly decisions?: readonly string[];
  readonly openQuestions?: readonly string[];
  readonly files?: readonly string[];
  readonly createdBy: string;
}

export interface ConversationHit extends Authored {
  readonly sessionId: string;
  readonly sessionTitle: string | null;
  readonly agent: string;
  readonly type: AgentEventType;
  readonly timestamp: string;
  readonly text: string;
}

export interface SessionSummary extends Authored {
  readonly sessionId: string;
  readonly agent: string;
  readonly title: string;
  readonly gitBranch: string | null;
  readonly updatedAt: string | null;
  readonly messages: number;
  readonly lastAssistantMessage: string | null;
}

export interface HistoryPage {
  readonly session: SessionSummary;
  readonly messages: readonly Pick<ConversationMessage, 'role' | 'timestamp' | 'text'>[];
  /** Pass as `offset` to continue. Null at the end. */
  readonly nextOffset: number | null;
}

/**
 * Curated knowledge and context retrieval for exactly one project. It is constructed with that
 * project and offers no way to name another, which is what keeps projects apart over MCP.
 */
export class ProjectMemory {
  /** What teammates shared with this project. Null if it is not connected to a team. */
  readonly team: TeamView | null;

  constructor(
    private readonly store: ContextStore,
    private readonly redactor: Redactor,
    readonly project: Project,
  ) {
    const link = store.team.getLink(project.id);
    this.team = link && new TeamView(store, link);
  }

  save(input: MemoryInput): Memory {
    return this.#persist(input.kind, input.title, input.body, input.createdBy);
  }

  createHandoff(input: HandoffInput): Memory {
    const section = (heading: string, items: readonly string[] = []): string[] =>
      items.length === 0 ? [] : [`## ${heading}`, items.map((item) => `- ${item}`).join('\n')];
    const body = [
      input.summary,
      ...section('Next steps', input.nextSteps),
      ...section('Decisions', input.decisions),
      ...section('Open questions', input.openQuestions),
      ...section('Files', input.files),
    ].join('\n\n');
    return this.#persist('handoff', input.title, body, input.createdBy);
  }

  /** The given handoff, or the most recent one of this project, including those of teammates. */
  getHandoff(id?: string): AuthoredMemory | null {
    if (id === undefined) {
      const [first] = this.store.listMemories(this.project.id, { kinds: ['handoff'], limit: 1 });
      const mine = own(first ?? null);
      const shared = this.team?.latestHandoff() ?? null;
      return mine && shared
        ? mine.createdAt >= shared.createdAt
          ? mine
          : shared
        : (mine ?? shared);
    }
    const memory = parseTeamId(id)
      ? this.team?.memories().find((m) => m.id === id)
      : own(this.store.getMemory(this.project.id, id));
    return memory?.kind === 'handoff' ? memory : null;
  }

  /** The user's own and shared memories, newest first. */
  memories({
    kinds,
    limit,
  }: { readonly kinds?: readonly MemoryKind[]; readonly limit?: number } = {}): AuthoredMemory[] {
    const mine = this.store.listMemories(this.project.id, {
      ...(kinds && { kinds }),
      ...(limit !== undefined && { limit }),
    });
    const shared = (this.team?.memories() ?? []).filter((m) => !kinds || kinds.includes(m.kind));
    return [...mine.flatMap((m) => own(m) ?? []), ...shared]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  search(
    query: string,
    limit = 10,
  ): { readonly memories: AuthoredMemory[]; readonly conversations: ConversationHit[] } {
    // Prefer results containing every term, then fill up with partial matches, because
    // assistants tend to send whole phrases.
    const fill = <T>(find: (mode: MatchMode) => T[], id: (item: T) => string): T[] => {
      const results = new Map<string, T>();
      for (const mode of ['all', 'any'] as const) {
        if (results.size >= limit) break;
        for (const item of find(mode)) {
          if (results.size < limit && !results.has(id(item))) results.set(id(item), item);
        }
      }
      return [...results.values()];
    };
    const memories = fill(
      (mode) => this.store.searchMemories(this.project.id, query, limit, mode),
      (memory) => memory.id,
    ).flatMap((memory) => own(memory) ?? []);
    const conversations = fill(
      (match) => this.store.search(this.project.id, query, { limit, match }),
      (hit) => hit.event.id,
    ).map(toConversationHit);
    const { team } = this;
    if (!team) return { memories, conversations };
    const sharedMemories = fill(
      (mode) => team.searchMemories(query, limit, mode),
      (memory) => memory.id,
    );
    const sharedConversations = fill(
      (mode) => team.searchMessages(query, limit, mode),
      (hit) => `${hit.sessionId} ${hit.timestamp} ${hit.text}`,
    );
    return {
      memories: interleave(memories, sharedMemories, limit),
      conversations: interleave(conversations, sharedConversations, limit),
    };
  }

  recentSessions(limit = 10): SessionSummary[] {
    const mine = this.store
      .listSessions(this.project.id)
      .slice(0, limit)
      .map((session) => this.#summarize(session));
    return [...mine, ...(this.team?.sessions() ?? [])]
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .slice(0, limit);
  }

  /** Null if the session does not exist or belongs to another project. */
  history(sessionId: string, offset = 0, limit = 20): HistoryPage | null {
    if (parseTeamId(sessionId)) return this.team?.history(sessionId, offset, limit) ?? null;
    const session = this.store.getSession(sessionId);
    if (session?.projectId !== this.project.id) return null;
    const all = this.store.getConversation(sessionId);
    return toPage(this.#summarize(session), all, offset, limit);
  }

  /** A compact starting point. Details are left to `search` and `history`. */
  context() {
    const knowledge = this.memories({
      kinds: ['decision', 'convention', 'fact', 'bug-resolution', 'failed-approach', 'task'],
      limit: 20,
    });
    return {
      project: this.project.name,
      latestHandoff: this.getHandoff(),
      knowledge: knowledge.map(({ id, kind, title, body, createdBy, createdAt, author }) => ({
        id,
        kind,
        title,
        body: clip(body, EXCERPT),
        createdBy,
        createdAt,
        author,
      })),
      recentSessions: this.recentSessions(5),
      recentFiles: this.store.listRecentFiles(this.project.id, 15),
      ...(this.team && {
        team: { activity: this.team.activity(), openTasks: this.team.tasks() },
      }),
    };
  }

  #persist(kind: MemoryKind, rawTitle: string, rawBody: string, rawAuthor: string): Memory {
    const redact = (text: string): string => this.redactor.redact(text).text;
    const [title, body] = [redact(rawTitle), redact(rawBody)];
    // Derived from the content, so that an assistant repeating itself does not add duplicates.
    const id = deterministicId('memory', this.project.id, kind, title, body);
    this.store.upsertProject(this.project);
    this.store.saveMemory({
      schemaVersion: SCHEMA_VERSION,
      id,
      projectId: this.project.id,
      kind,
      title,
      body,
      createdBy: redact(rawAuthor),
      createdAt: new Date().toISOString(),
      ownership: LOCAL_PRIVATE,
    });
    const saved = this.store.getMemory(this.project.id, id);
    if (!saved) throw new Error('Memory was deleted while it was being saved');
    return saved;
  }

  #summarize(session: Session): SessionSummary {
    const digest = this.store.getDigest(session.id);
    const { lastAssistantMessage: last, firstUserMessage: first } = digest;
    return {
      sessionId: session.id,
      agent: session.agentId,
      title: session.title ?? (first === null ? '(untitled)' : clip(first, 80)),
      gitBranch: session.gitBranch,
      updatedAt: session.updatedAt,
      messages: digest.messages,
      lastAssistantMessage: last === null ? null : clip(last, EXCERPT),
      author: null,
    };
  }
}

function toConversationHit({ event, sessionTitle, snippet }: SearchHit): ConversationHit {
  return {
    sessionId: event.sessionId,
    sessionTitle,
    agent: event.provenance.agentId,
    type: event.type,
    timestamp: event.timestamp,
    // Short messages are more useful whole than as a snippet.
    text: event.text.length <= EXCERPT ? event.text : snippet,
    author: null,
  };
}

function own(memory: Memory | null): AuthoredMemory | null {
  return memory && { ...memory, author: null };
}

/** Alternates, because the scores of two separate indexes cannot be compared. */
function interleave<T>(a: readonly T[], b: readonly T[], limit: number): T[] {
  const longest = Math.max(a.length, b.length);
  return Array.from({ length: longest }, (_, i) => [a[i], b[i]])
    .flat()
    .filter((item) => item !== undefined)
    .slice(0, limit);
}
