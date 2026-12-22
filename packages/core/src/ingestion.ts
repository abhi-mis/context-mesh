import type { AgentAdapter, RecordIssue, SessionHeader, SessionRef } from '@contextmesh/adapters';
import {
  LOCAL_PRIVATE,
  sessionIdFor,
  type AgentEvent,
  type Project,
  type Session,
} from '@contextmesh/contracts';
import type { Redactor } from '@contextmesh/security';
import type { ContextStore } from '@contextmesh/storage';
import { canonicalPath, isWithin, pathKey } from './paths.js';
import type { ProjectResolver } from './project-resolver.js';

export interface IngestionPolicy {
  /**
   * Tool output often contains whole files and command output, so it is omitted by default:
   * only the fact that a tool returned, and whether it failed, is stored.
   */
  readonly storeToolOutput: boolean;
  /** Tool inputs and outputs longer than this are cut after redaction. */
  readonly maxToolTextLength: number;
}

export const DEFAULT_POLICY: IngestionPolicy = { storeToolOutput: false, maxToolTextLength: 4000 };

export interface IngestOptions {
  /**
   * Directory whose conversations the user authorized. Ingestion is refused, before anything
   * is stored, if the session was recorded elsewhere. Required for the first import from agents
   * that do not record a working directory, which then becomes the session's directory.
   */
  readonly authorizedPath?: string;
}

export interface IngestionReport {
  readonly session: Session;
  readonly project: Project;
  readonly inserted: number;
  readonly duplicates: number;
  readonly issues: readonly RecordIssue[];
  readonly ignored: Readonly<Record<string, number>>;
  readonly redactions: Readonly<Record<string, number>>;
  /** The source was rewritten since the last run and was read again from the beginning. */
  readonly restarted: boolean;
}

export interface SyncFailure {
  readonly nativeSessionId: string;
  readonly error: unknown;
}

export class IngestionError extends Error {
  override readonly name = 'IngestionError';
}

export class IngestionEngine {
  readonly #policy: IngestionPolicy;

  constructor(
    private readonly store: ContextStore,
    private readonly resolver: ProjectResolver,
    private readonly redactor: Redactor,
    policy: Partial<IngestionPolicy> = {},
  ) {
    this.#policy = { ...DEFAULT_POLICY, ...policy };
  }

  /** Imports a session, or whatever was appended to it since the previous call. */
  async ingest(
    adapter: AgentAdapter,
    ref: SessionRef,
    options: IngestOptions = {},
  ): Promise<IngestionReport> {
    const sessionId = sessionIdFor(ref.agentId, ref.nativeSessionId);
    const stored = this.store.getSession(sessionId);
    // A stored session was authorized before, so following it does not need the header again.
    const header =
      stored && options.authorizedPath === undefined
        ? stored
        : await this.#authorize(adapter, ref, options.authorizedPath);

    const redactions: Record<string, number> = {};
    const redact = (text: string): string => {
      const result = this.redactor.redact(text);
      addCounts(redactions, result.counts);
      return result.text;
    };

    const project = await this.#assignProject(stored, header.cwd);
    let session: Session = {
      id: sessionId,
      agentId: ref.agentId,
      nativeSessionId: ref.nativeSessionId,
      projectId: project.id,
      title: null,
      cwd: header.cwd,
      gitBranch: header.gitBranch,
      agentVersion: header.agentVersion,
      startedAt: null,
      updatedAt: null,
      ownership: LOCAL_PRIVATE,
    };

    let inserted = 0;
    let seen = 0;
    let restarted = false;
    let exists = stored !== null;
    const issues: RecordIssue[] = [];
    const ignored: Record<string, number> = {};
    const cursor = this.store.getCheckpoint(sessionId)?.cursor ?? null;

    for await (const batch of adapter.readEvents(ref, cursor)) {
      if (stored?.projectId === project.id && batch.cursor === cursor) continue; // Unchanged.
      const events = batch.events.map((event) => this.#applyPolicy(event, redact));
      const times = events.map((event) => event.timestamp).sort();
      session = {
        ...session,
        title: batch.title === null ? session.title : redact(batch.title),
        startedAt: session.startedAt ?? times[0] ?? null,
        updatedAt: times.at(-1) ?? session.updatedAt,
      };
      // Deleted by the user while it was being read. Do not bring it back.
      if (exists && !this.store.getSession(sessionId)) {
        exists = false;
        break;
      }
      exists = true;
      inserted += this.store.commitBatch(session, events, {
        sourcePath: ref.sourcePath,
        cursor: batch.cursor,
      });
      seen += events.length;
      restarted ||= batch.restarted;
      issues.push(...batch.issues);
      addCounts(ignored, batch.ignored);
    }

    // Frequent polls that find nothing would otherwise fill the table.
    const active = !stored || seen > 0 || issues.length > 0 || sum(ignored) > 0;
    if (active && exists)
      this.store.recordRun({
        sessionId,
        finishedAt: new Date().toISOString(),
        inserted,
        duplicates: seen - inserted,
        malformed: issues.length,
        ignored: sum(ignored),
        redactions: sum(redactions),
      });
    return {
      session: this.store.getSession(sessionId) ?? session,
      project,
      inserted,
      duplicates: seen - inserted,
      issues,
      ignored,
      redactions,
      restarted,
    };
  }

  /** Establishes where a session took place, and that it is where the user said it was. */
  async #authorize(
    adapter: AgentAdapter,
    ref: SessionRef,
    authorizedPath: string | undefined,
  ): Promise<SessionHeader & { readonly cwd: string }> {
    const header = await adapter.readHeader(ref);
    if (header === null) {
      throw new IngestionError(`Session ${ref.nativeSessionId} contains no conversation yet`);
    }
    if (authorizedPath === undefined) {
      if (header.cwd !== null) return { ...header, cwd: header.cwd };
      throw new IngestionError(
        `${adapter.displayName} does not record the project of ${ref.nativeSessionId}; state it`,
      );
    }
    const known = header.cwd === null ? (header.pathEvidence ?? []) : [canonicalPath(header.cwd)];
    const authorized = pathKey(canonicalPath(authorizedPath));
    if (known.length > 0 && !known.some((path) => isWithin(pathKey(path), authorized))) {
      throw new IngestionError(
        `Session ${ref.nativeSessionId} was not recorded in ${authorizedPath}`,
      );
    }
    return { ...header, cwd: header.cwd ?? authorizedPath };
  }

  /**
   * Ingests what was appended to sessions the user already imported. Never imports new ones.
   * One unreadable session does not prevent the others from being updated.
   */
  async syncImported(
    adapters: readonly AgentAdapter[],
    projectId?: string,
  ): Promise<{ readonly reports: IngestionReport[]; readonly failures: SyncFailure[] }> {
    const reports: IngestionReport[] = [];
    const failures: SyncFailure[] = [];
    const imported = new Set(this.store.listSessions(projectId).map((session) => session.id));
    const agents = new Set(this.store.listSessions(projectId).map((session) => session.agentId));
    for (const adapter of adapters) {
      if (!agents.has(adapter.agentId)) continue;
      for (const ref of await adapter.discoverSessions({ kind: 'all' })) {
        if (!imported.has(sessionIdFor(ref.agentId, ref.nativeSessionId))) continue;
        try {
          reports.push(await this.ingest(adapter, ref));
        } catch (error) {
          failures.push({ nativeSessionId: ref.nativeSessionId, error });
        }
      }
    }
    return { reports, failures };
  }

  /**
   * A stored session keeps its project unless the user mapped it explicitly. Otherwise deleting
   * or moving a checkout would silently reassign its history to a path-based project.
   */
  async #assignProject(stored: Session | null, cwd: string): Promise<Project> {
    const current = stored && this.store.getProject(stored.projectId);
    if (current && !this.store.findProjectMapping(pathKey(canonicalPath(cwd)))) return current;
    const { project, repository } = await this.resolver.resolve(cwd);
    this.store.upsertProject(project);
    if (repository) this.store.upsertRepository(repository);
    return project;
  }

  #applyPolicy(event: AgentEvent, redact: (text: string) => string): AgentEvent {
    switch (event.type) {
      case 'message.user':
      case 'message.assistant':
        return { ...event, text: redact(event.text) };
      case 'tool.call':
        return {
          ...event,
          ...this.#limit(redact(event.text)),
          filePaths: event.filePaths.map(redact),
        };
      case 'tool.result':
        return this.#policy.storeToolOutput
          ? { ...event, ...this.#limit(redact(event.text)) }
          : { ...event, text: '', truncated: event.text !== '' };
    }
  }

  /** Must run after redaction: a cut could otherwise leave half a secret unrecognizable. */
  #limit(text: string): { text: string; truncated: boolean } {
    const max = this.#policy.maxToolTextLength;
    return text.length <= max
      ? { text, truncated: false }
      : { text: text.slice(0, max), truncated: true };
  }
}

function addCounts(target: Record<string, number>, source: Readonly<Record<string, number>>): void {
  for (const [key, n] of Object.entries(source)) target[key] = (target[key] ?? 0) + n;
}

function sum(counts: Readonly<Record<string, number>>): number {
  return Object.values(counts).reduce((total, n) => total + n, 0);
}
