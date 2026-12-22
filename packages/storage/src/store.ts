import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  AgentEventSchema,
  MemorySchema,
  SCHEMA_VERSION,
  ProjectSchema,
  RepositorySchema,
  SessionSchema,
  type AgentEvent,
  type AgentEventType,
  type ConversationMessage,
  type Memory,
  type MemoryKind,
  type Project,
  type Repository,
  type Session,
} from '@contextmesh/contracts';
import { toFtsQuery, type MatchMode } from './fts.js';
import { MIGRATIONS } from './migrations.js';
import { TeamStore } from './team-store.js';

export interface Checkpoint {
  readonly sourcePath: string;
  readonly cursor: string;
}

export interface IngestionRun {
  readonly sessionId: string;
  readonly finishedAt: string;
  readonly inserted: number;
  readonly duplicates: number;
  readonly malformed: number;
  readonly ignored: number;
  readonly redactions: number;
}

export interface SearchOptions {
  readonly limit?: number;
  readonly match?: MatchMode;
  readonly agentId?: string;
  readonly types?: readonly AgentEventType[];
  /** ISO timestamp; only events at or after it are returned. */
  readonly since?: string;
  /** Case-insensitive substring of a file path recorded on the event. */
  readonly file?: string;
}

export interface SearchHit {
  readonly event: AgentEvent;
  readonly sessionTitle: string | null;
  readonly snippet: string;
  /** Higher is better. Only comparable within one result list. */
  readonly score: number;
}

export interface SessionDigest {
  readonly messages: number;
  readonly firstUserMessage: string | null;
  readonly lastAssistantMessage: string | null;
}

export interface StoreStats {
  readonly projects: number;
  readonly sessions: number;
  readonly events: number;
  readonly memories: number;
  readonly eventsByType: Readonly<Record<string, number>>;
  readonly runs: number;
  readonly inserted: number;
  readonly duplicates: number;
  readonly malformed: number;
  readonly ignored: number;
  readonly redactions: number;
}

type Row = Record<string, unknown>;

const BUSY_TIMEOUT_MS = 10_000;

export class ContextStore {
  readonly #db: DatabaseSync;
  /** Sharing with a team, and the local copy of what teammates shared. */
  readonly team: TeamStore;

  /** Opens (creating and migrating if necessary) a store. `:memory:` is supported. */
  constructor(path: string) {
    const onDisk = path !== ':memory:';
    if (onDisk) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    try {
      // No effect on Windows, where the user profile ACL applies instead.
      if (onDisk) chmodSync(path, 0o600);
      this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
      if (onDisk) this.#enableWal();
      this.#migrate();
    } catch (error) {
      this.#db.close();
      throw error;
    }
    this.team = new TeamStore(this.#db, (work) => this.#transaction(work));
  }

  close(): void {
    this.#db.close();
  }

  // --- Projects -----------------------------------------------------------

  upsertProject(project: Project): void {
    this.#db
      .prepare(
        `INSERT INTO projects (id, name, identity_kind, identity_key) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(project.id, project.name, project.identityKind, project.identityKey);
  }

  upsertRepository(repository: Repository): void {
    this.#db
      .prepare(
        `INSERT INTO repositories (id, project_id, root_path, remote_key) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           project_id = excluded.project_id, remote_key = excluded.remote_key`,
      )
      .run(repository.id, repository.projectId, repository.rootPath, repository.remoteKey);
  }

  listProjects(): Project[] {
    return this.#db.prepare('SELECT * FROM projects ORDER BY name, id').all().map(toProject);
  }

  getProject(id: string): Project | null {
    const row = this.#db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return row ? toProject(row) : null;
  }

  renameProject(id: string, name: string): void {
    this.#db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, id);
  }

  /**
   * Moves everything from one project into another and removes the first. Needed when the
   * identity of a directory changes, for example because it became a Git repository.
   */
  mergeProjects(fromId: string, into: Project): void {
    if (fromId === into.id) throw new Error('Cannot merge a project into itself');
    this.#transaction(() => {
      this.upsertProject(into);
      for (const table of ['sessions', 'memories', 'repositories', 'project_mappings']) {
        this.#db
          .prepare(`UPDATE ${table} SET project_id = ? WHERE project_id = ?`)
          .run(into.id, fromId);
      }
      this.#db.prepare('DELETE FROM projects WHERE id = ?').run(fromId);
    });
  }

  listRepositories(projectId: string): Repository[] {
    return this.#db
      .prepare('SELECT * FROM repositories WHERE project_id = ? ORDER BY root_path')
      .all(projectId)
      .map((row) =>
        RepositorySchema.parse({
          id: row['id'],
          projectId: row['project_id'],
          rootPath: row['root_path'],
          remoteKey: row['remote_key'],
        }),
      );
  }

  setProjectMapping(pathKey: string, project: Project): void {
    this.#transaction(() => {
      this.upsertProject(project);
      this.#db
        .prepare(
          `INSERT INTO project_mappings (path_key, project_id) VALUES (?, ?)
           ON CONFLICT (path_key) DO UPDATE SET project_id = excluded.project_id`,
        )
        .run(pathKey, project.id);
    });
  }

  /** The mapping for the longest path that equals or contains `pathKey`. */
  findProjectMapping(pathKey: string): Project | null {
    const row = this.#db
      .prepare(
        `SELECT p.* FROM project_mappings m JOIN projects p ON p.id = m.project_id
         WHERE m.path_key = :path OR substr(:path, 1, length(m.path_key) + 1) = m.path_key || '/'
         ORDER BY length(m.path_key) DESC LIMIT 1`,
      )
      .get({ path: pathKey });
    return row ? toProject(row) : null;
  }

  // --- Sessions -----------------------------------------------------------

  getSession(id: string): Session | null {
    const row = this.#db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? toSession(row) : null;
  }

  listSessions(projectId?: string): Session[] {
    const rows =
      projectId === undefined
        ? this.#db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC, id').all()
        : this.#db
            .prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC, id')
            .all(projectId);
    return rows.map(toSession);
  }

  getCheckpoint(sessionId: string): Checkpoint | null {
    const row = this.#db
      .prepare('SELECT source_path, cursor FROM ingestion_checkpoints WHERE session_id = ?')
      .get(sessionId);
    return row ? { sourcePath: String(row['source_path']), cursor: String(row['cursor']) } : null;
  }

  /**
   * Atomically stores a batch of events together with the cursor that follows it, so a
   * crash can never record progress for events that were not written. Events that already
   * exist are left untouched. Returns the number of newly inserted events.
   */
  commitBatch(session: Session, events: readonly AgentEvent[], checkpoint: Checkpoint): number {
    return this.#transaction(() => {
      this.#upsertSession(session);
      const insert = this.#db.prepare(
        `INSERT INTO events
           (id, session_id, type, timestamp, source_position, block_index, text, file_paths, body)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      );
      let inserted = 0;
      for (const event of events) {
        const { text, ...body } = AgentEventSchema.parse(event);
        if (event.sessionId !== session.id) {
          throw new Error(`Event ${event.id} does not belong to session ${session.id}`);
        }
        const result = insert.run(
          event.id,
          event.sessionId,
          event.type,
          event.timestamp,
          event.provenance.sourcePosition,
          event.provenance.blockIndex,
          text,
          event.type === 'tool.call' ? event.filePaths.join('\n') : '',
          JSON.stringify(body),
        );
        inserted += Number(result.changes);
      }
      this.#db
        .prepare(
          `INSERT INTO ingestion_checkpoints (session_id, source_path, cursor) VALUES (?, ?, ?)
           ON CONFLICT (session_id) DO UPDATE SET
             source_path = excluded.source_path, cursor = excluded.cursor`,
        )
        .run(session.id, checkpoint.sourcePath, checkpoint.cursor);
      return inserted;
    });
  }

  recordRun(run: IngestionRun): void {
    this.#db
      .prepare(
        `INSERT INTO ingestion_runs
           (session_id, finished_at, inserted, duplicates, malformed, ignored, redactions)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.sessionId,
        run.finishedAt,
        run.inserted,
        run.duplicates,
        run.malformed,
        run.ignored,
        run.redactions,
      );
  }

  getSessionEvents(sessionId: string): AgentEvent[] {
    return this.#db
      .prepare(
        'SELECT text, body FROM events WHERE session_id = ? ORDER BY source_position, block_index',
      )
      .all(sessionId)
      .map(toEvent);
  }

  getConversation(sessionId: string): ConversationMessage[] {
    return this.getSessionEvents(sessionId).flatMap((event) =>
      event.type === 'message.user' || event.type === 'message.assistant'
        ? [
            {
              id: event.id,
              sessionId: event.sessionId,
              role: event.type === 'message.user' ? ('user' as const) : ('assistant' as const),
              text: event.text,
              timestamp: event.timestamp,
            },
          ]
        : [],
    );
  }

  getDigest(sessionId: string): SessionDigest {
    const text = (type: AgentEventType, order: 'ASC' | 'DESC'): string | null => {
      const row = this.#db
        .prepare(
          `SELECT text FROM events WHERE session_id = ? AND type = ?
           ORDER BY source_position ${order}, block_index ${order} LIMIT 1`,
        )
        .get(sessionId, type);
      return row ? String(row['text']) : null;
    };
    const row = this.#db
      .prepare("SELECT count(*) AS n FROM events WHERE session_id = ? AND type LIKE 'message.%'")
      .get(sessionId);
    return {
      messages: Number(row?.['n'] ?? 0),
      firstUserMessage: text('message.user', 'ASC'),
      lastAssistantMessage: text('message.assistant', 'DESC'),
    };
  }

  /** Distinct files that the project's latest sessions touched, most recent first. */
  listRecentFiles(projectId: string, limit: number): string[] {
    const rows = this.#db
      .prepare(
        `SELECT file_paths FROM events
         WHERE file_paths <> '' AND session_id IN (
           SELECT id FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT 20)
         ORDER BY timestamp DESC LIMIT 500`,
      )
      .all(projectId);
    const files = new Set(rows.flatMap((row) => String(row['file_paths']).split('\n')));
    return [...files].slice(0, limit);
  }

  // --- Memories -----------------------------------------------------------

  /** Returns false if an identical memory already exists. */
  saveMemory(memory: Memory): boolean {
    const m = MemorySchema.parse(memory);
    const result = this.#db
      .prepare(
        `INSERT INTO memories
           (id, project_id, kind, title, body, created_by, created_at, owner_id, visibility)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .run(
        m.id,
        m.projectId,
        m.kind,
        m.title,
        m.body,
        m.createdBy,
        m.createdAt,
        m.ownership.ownerId,
        m.ownership.visibility,
      );
    return result.changes > 0;
  }

  getMemory(projectId: string, id: string): Memory | null {
    const row = this.#db
      .prepare('SELECT * FROM memories WHERE project_id = ? AND id = ?')
      .get(projectId, id);
    return row ? toMemory(row) : null;
  }

  listMemories(
    projectId: string,
    options: { readonly kinds?: readonly MemoryKind[]; readonly limit?: number } = {},
  ): Memory[] {
    return this.#db
      .prepare(
        `SELECT * FROM memories WHERE project_id = :projectId
           AND (:kinds IS NULL OR kind IN (SELECT value FROM json_each(:kinds)))
         ORDER BY created_at DESC, seq DESC LIMIT :limit`,
      )
      .all({
        projectId,
        kinds: options.kinds ? JSON.stringify(options.kinds) : null,
        limit: options.limit ?? -1,
      })
      .map(toMemory);
  }

  searchMemories(projectId: string, query: string, limit: number, mode?: MatchMode): Memory[] {
    const match = toFtsQuery(query, mode);
    if (match === null) return [];
    // A match in the title counts more than one in the body.
    return this.#db
      .prepare(
        `SELECT m.* FROM memories_fts JOIN memories m ON m.seq = memories_fts.rowid
         WHERE memories_fts MATCH ? AND m.project_id = ?
         ORDER BY bm25(memories_fts, 3.0, 1.0), m.created_at DESC LIMIT ?`,
      )
      .all(match, projectId, limit)
      .map(toMemory);
  }

  deleteMemory(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    this.#flushDeleted();
    return result.changes > 0;
  }

  // --- Search -------------------------------------------------------------

  /**
   * Full-text search within exactly one project. `projectId` is mandatory so that callers
   * cannot query across projects by omission.
   */
  search(projectId: string, query: string, options: SearchOptions = {}): SearchHit[] {
    const match = toFtsQuery(query, options.match);
    if (match === null) return [];
    const where = ['events_fts MATCH :match', 's.project_id = :projectId'];
    const params: Record<string, SQLInputValue> = {
      match,
      projectId,
      limit: options.limit ?? 20,
      now: new Date().toISOString(),
    };
    if (options.agentId !== undefined) {
      where.push('s.agent_id = :agentId');
      params['agentId'] = options.agentId;
    }
    if (options.types !== undefined) {
      where.push('e.type IN (SELECT value FROM json_each(:types))');
      params['types'] = JSON.stringify(options.types);
    }
    if (options.since !== undefined) {
      where.push('e.timestamp >= :since');
      params['since'] = new Date(options.since).toISOString();
    }
    if (options.file !== undefined) {
      where.push('instr(lower(e.file_paths), lower(:file)) > 0');
      params['file'] = options.file;
    }
    // bm25 is negative (lower is better). Recency can raise a score by at most 50%, so it
    // breaks near-ties without hiding strong old matches.
    const ranked = this.#db
      .prepare(
        `SELECT e.seq, -bm25(events_fts) * (1.0 + 0.5 / (1.0 +
                  max(0.0, julianday(:now) - julianday(e.timestamp)) / 30.0)) AS score
         FROM events_fts
         JOIN events e ON e.seq = events_fts.rowid
         JOIN sessions s ON s.id = e.session_id
         WHERE ${where.join(' AND ')}
         ORDER BY score DESC, e.timestamp DESC, e.seq
         LIMIT :limit`,
      )
      .all(params);
    // Separately, because reading and excerpting the text of every match is what takes long.
    const read = this.#db.prepare(
      `SELECT e.text, e.body, s.title,
              snippet(events_fts, 0, '[', ']', ' … ', 24) AS snippet
       FROM events_fts
       JOIN events e ON e.seq = events_fts.rowid
       JOIN sessions s ON s.id = e.session_id
       WHERE events_fts MATCH ? AND events_fts.rowid = ?`,
    );
    return ranked.flatMap(({ seq, score }) => {
      const row = read.get(match, Number(seq));
      if (!row) return []; // Deleted meanwhile.
      return [
        {
          event: toEvent(row),
          sessionTitle: row['title'] === null ? null : String(row['title']),
          snippet: String(row['snippet']),
          score: Number(score),
        },
      ];
    });
  }

  // --- Retention and statistics -------------------------------------------

  deleteSession(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    this.#flushDeleted();
    return result.changes > 0;
  }

  deleteProject(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    this.#flushDeleted();
    return result.changes > 0;
  }

  /** Sessions whose last activity is before `cutoff` (ISO timestamp). */
  listSessionsInactiveSince(cutoff: string): Session[] {
    return this.#db
      .prepare('SELECT * FROM sessions WHERE updated_at < ? ORDER BY updated_at')
      .all(new Date(cutoff).toISOString())
      .map(toSession);
  }

  stats(): StoreStats {
    const count = (sql: string): number => Number(this.#db.prepare(sql).get()?.['n'] ?? 0);
    const runs = this.#db
      .prepare(
        `SELECT count(*) AS runs, total(inserted) AS inserted, total(duplicates) AS duplicates,
                total(malformed) AS malformed, total(ignored) AS ignored,
                total(redactions) AS redactions FROM ingestion_runs`,
      )
      .get();
    const byType = this.#db
      .prepare('SELECT type, count(*) AS n FROM events GROUP BY type ORDER BY type')
      .all();
    return {
      projects: count('SELECT count(*) AS n FROM projects'),
      sessions: count('SELECT count(*) AS n FROM sessions'),
      events: count('SELECT count(*) AS n FROM events'),
      memories: count('SELECT count(*) AS n FROM memories'),
      eventsByType: Object.fromEntries(byType.map((r) => [String(r['type']), Number(r['n'])])),
      runs: Number(runs?.['runs'] ?? 0),
      inserted: Number(runs?.['inserted'] ?? 0),
      duplicates: Number(runs?.['duplicates'] ?? 0),
      malformed: Number(runs?.['malformed'] ?? 0),
      ignored: Number(runs?.['ignored'] ?? 0),
      redactions: Number(runs?.['redactions'] ?? 0),
    };
  }

  schemaVersion(): number {
    return Number(this.#db.prepare('PRAGMA user_version').get()?.['user_version'] ?? 0);
  }

  // --- Internals ----------------------------------------------------------

  #upsertSession(session: Session): void {
    const s = SessionSchema.parse(session);
    this.#db
      .prepare(
        `INSERT INTO sessions (id, agent_id, native_session_id, project_id, title, cwd, git_branch,
           agent_version, started_at, updated_at, owner_id, visibility)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           project_id = excluded.project_id,
           title = coalesce(excluded.title, title),
           git_branch = coalesce(excluded.git_branch, git_branch),
           agent_version = coalesce(excluded.agent_version, agent_version),
           started_at = min(coalesce(started_at, excluded.started_at),
                            coalesce(excluded.started_at, started_at)),
           updated_at = max(coalesce(updated_at, excluded.updated_at),
                            coalesce(excluded.updated_at, updated_at))`,
      )
      .run(
        s.id,
        s.agentId,
        s.nativeSessionId,
        s.projectId,
        s.title,
        s.cwd,
        s.gitBranch,
        s.agentVersion,
        s.startedAt,
        s.updatedAt,
        s.ownership.ownerId,
        s.ownership.visibility,
      );
  }

  #transaction<T>(work: () => T): T {
    // IMMEDIATE takes the write lock up front, so concurrent writers queue on the busy
    // timeout instead of failing when a read lock is upgraded.
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #enableWal(): void {
    // Switching a brand-new file to WAL needs an exclusive lock and does not always honour
    // the busy timeout, so processes opening it simultaneously retry briefly.
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        this.#db.exec('PRAGMA journal_mode = WAL');
        return;
      } catch (error) {
        if (!isBusy(error) || Date.now() > deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  }

  #migrate(): void {
    const latest = MIGRATIONS.at(-1)?.version ?? 0;
    if (this.schemaVersion() === latest) return;
    this.#transaction(() => {
      // Re-read under the write lock: another process may have migrated meanwhile.
      const current = this.schemaVersion();
      if (current > latest) {
        throw new Error(
          `Database schema version ${current} is newer than supported version ${latest}; update ContextMesh.`,
        );
      }
      for (const migration of MIGRATIONS) {
        if (migration.version <= current) continue;
        this.#db.exec(migration.sql);
        this.#db.exec(`PRAGMA user_version = ${migration.version}`);
      }
    });
  }

  /** Moves deletions out of the write-ahead log, which would otherwise retain old pages. */
  #flushDeleted(): void {
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
}

function isBusy(error: unknown): boolean {
  // SQLITE_BUSY = 5; extended codes keep it in the low byte.
  return (
    error instanceof Error &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    (error.errcode & 0xff) === 5
  );
}

function toProject(row: Row): Project {
  return ProjectSchema.parse({
    id: row['id'],
    name: row['name'],
    identityKind: row['identity_kind'],
    identityKey: row['identity_key'],
  });
}

function toSession(row: Row): Session {
  return SessionSchema.parse({
    id: row['id'],
    agentId: row['agent_id'],
    nativeSessionId: row['native_session_id'],
    projectId: row['project_id'],
    title: row['title'],
    cwd: row['cwd'],
    gitBranch: row['git_branch'],
    agentVersion: row['agent_version'],
    startedAt: row['started_at'],
    updatedAt: row['updated_at'],
    ownership: { ownerId: row['owner_id'], visibility: row['visibility'] },
  });
}

function toEvent(row: Row): AgentEvent {
  const body = JSON.parse(String(row['body'])) as Record<string, unknown>;
  return AgentEventSchema.parse({ ...body, text: row['text'] });
}

function toMemory(row: Row): Memory {
  return MemorySchema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: row['id'],
    projectId: row['project_id'],
    kind: row['kind'],
    title: row['title'],
    body: row['body'],
    createdBy: row['created_by'],
    createdAt: row['created_at'],
    ownership: { ownerId: row['owner_id'], visibility: row['visibility'] },
  });
}
