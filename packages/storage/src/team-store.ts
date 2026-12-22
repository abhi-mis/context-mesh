import type { DatabaseSync } from 'node:sqlite';
import {
  ConversationMessageSchema,
  TaskActionSchema,
  TaskOutcomeSchema,
  TeamActivitySchema,
  TeamMemberSchema,
  TeamMemorySchema,
  TeamRoleSchema,
  TeamSessionSchema,
  TeamTaskSchema,
  type ConversationMessage,
  type TaskAction,
  type TaskOutcome,
  type TeamActivity,
  type TeamMember,
  type TeamMemory,
  type TeamMessage,
  type TeamRole,
  type TeamSession,
  type TeamTask,
} from '@contextmesh/contracts';
import { toFtsQuery, type MatchMode } from './fts.js';

export interface TeamLink {
  readonly projectId: string;
  readonly server: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly remoteId: string;
  readonly remoteName: string;
  readonly role: TeamRole;
  readonly shareActivity: boolean;
  /** Server version the local copy corresponds to. */
  readonly version: string | null;
  readonly syncedAt: string | null;
}

export type ShareKind = 'session' | 'memory' | 'activity';
export type MemoryScope = 'project' | 'workspace';

export interface Account {
  readonly server: string;
  readonly userId: string;
}

export interface Share {
  readonly remoteId: string;
  readonly kind: ShareKind;
  readonly id: string;
  readonly pushed: number;
  readonly state: string;
}

export interface TeamContent {
  readonly members: readonly TeamMember[];
  readonly sessions: readonly TeamSession[];
  readonly memories: readonly TeamMemory[];
  readonly tasks: readonly TeamTask[];
}

export interface TeamMessageHit {
  readonly session: TeamSession;
  readonly role: 'user' | 'assistant';
  readonly sentAt: string;
  readonly text: string;
}

type Row = Record<string, unknown>;
type LinkRef = Pick<TeamLink, 'projectId' | 'remoteId'>;

/** State of a share that was withdrawn from the server, followed by when. */
const WITHDRAWN = 'withdrawn:';

/** Server copies whose original was deleted, moved, or is no longer shared. */
const NOT_SHARED = `NOT EXISTS (
  SELECT 1 FROM team_links l
  WHERE l.server = t.server AND l.user_id = t.user_id AND l.remote_id = t.remote_id
    AND CASE t.kind
      WHEN 'session' THEN EXISTS (SELECT 1 FROM sessions s WHERE s.id = t.id
        AND s.project_id = l.project_id AND s.visibility = 'workspace')
      WHEN 'activity' THEN l.share_activity = 1
      ELSE EXISTS (SELECT 1 FROM memories m WHERE m.id = t.id
        AND m.project_id = l.project_id AND m.visibility = 'workspace')
    END)`;

/** When a share was withdrawn from the server, in milliseconds. Null if it was not. */
export function withdrawnAt(share: Share): number | null {
  return share.state.startsWith(WITHDRAWN) ? Date.parse(share.state.slice(WITHDRAWN.length)) : null;
}

/** Finished requests are kept this long for the assistant to read. */
const REQUEST_LIFETIME_MS = 60_000;

export class TeamStore {
  readonly #db: DatabaseSync;
  readonly #transaction: <T>(work: () => T) => T;

  constructor(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
    this.#db = db;
    this.#transaction = transaction;
  }

  // --- Link and consent -----------------------------------------------------

  /** Replaces an existing link, which makes everything shared through it private first. */
  link(link: Omit<TeamLink, 'shareActivity' | 'version' | 'syncedAt'>): void {
    this.#transaction(() => {
      this.#unlink(link.projectId);
      this.#db
        .prepare(
          `INSERT INTO team_links (project_id, server, user_id, workspace_id, workspace_name,
             remote_id, remote_name, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          link.projectId,
          link.server,
          link.userId,
          link.workspaceId,
          link.workspaceName,
          link.remoteId,
          link.remoteName,
          link.role,
        );
    });
  }

  /** Makes everything in the project private and deletes the local copy of the team's data. */
  unlink(projectId: string): void {
    this.#unlink(projectId);
    // Move the deletion out of the write-ahead log, which would otherwise retain old pages.
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  getLink(projectId: string): TeamLink | null {
    const row = this.#db.prepare('SELECT * FROM team_links WHERE project_id = ?').get(projectId);
    return row ? toLink(row) : null;
  }

  listLinks(): TeamLink[] {
    return this.#db.prepare('SELECT * FROM team_links ORDER BY project_id').all().map(toLink);
  }

  setShareActivity({ projectId, remoteId }: LinkRef, share: boolean): boolean {
    return (
      this.#db
        .prepare('UPDATE team_links SET share_activity = ? WHERE project_id = ? AND remote_id = ?')
        .run(share ? 1 : 0, projectId, remoteId).changes > 0
    );
  }

  /**
   * Returns false if the project is not connected to that team project any more, which is the one the
   * user agreed to, or does not contain the session.
   */
  shareSession({ projectId, remoteId }: LinkRef, id: string, shared: boolean): boolean {
    return (
      this.#db
        .prepare(
          `UPDATE sessions SET visibility = ? WHERE id = ? AND project_id = ?
             AND EXISTS (SELECT 1 FROM team_links l WHERE l.project_id = sessions.project_id
                           AND l.remote_id = ?)`,
        )
        .run(shared ? 'workspace' : 'private', id, projectId, remoteId).changes > 0
    );
  }

  /** Null makes the memory private again. */
  shareMemory({ projectId, remoteId }: LinkRef, id: string, scope: MemoryScope | null): boolean {
    return (
      this.#db
        .prepare(
          `UPDATE memories SET visibility = ?, workspace_wide = ? WHERE id = ? AND project_id = ?
             AND EXISTS (SELECT 1 FROM team_links l WHERE l.project_id = memories.project_id
                           AND l.remote_id = ?)`,
        )
        .run(
          scope === null ? 'private' : 'workspace',
          scope === 'workspace' ? 1 : 0,
          id,
          projectId,
          remoteId,
        ).changes > 0
    );
  }

  memoryScopes(projectId: string): Map<string, MemoryScope> {
    const rows = this.#db
      .prepare(
        "SELECT id, workspace_wide FROM memories WHERE project_id = ? AND visibility = 'workspace'",
      )
      .all(projectId);
    return new Map(
      rows.map((row) => [String(row['id']), row['workspace_wide'] === 1 ? 'workspace' : 'project']),
    );
  }

  // --- Sending --------------------------------------------------------------

  /** What has to be removed from the server. See `withdrawnAt` for what already was, once. */
  listWithdrawn({ server, userId }: Account): Share[] {
    return this.#db
      .prepare(
        `SELECT t.* FROM team_shares t WHERE t.server = ? AND t.user_id = ? AND ${NOT_SHARED}`,
      )
      .all(server, userId)
      .map(toShare);
  }

  /** Like `listWithdrawn`, but counts what only another login than this one can remove. */
  countStranded(account: Account | null): number {
    const row = this.#db
      .prepare(
        `SELECT count(*) AS n FROM team_shares t
         WHERE NOT (t.server = ? AND t.user_id = ?) AND t.state NOT LIKE '${WITHDRAWN}%'
           AND ${NOT_SHARED}`,
      )
      .get(account?.server ?? '', account?.userId ?? '');
    return Number(row?.['n'] ?? 0);
  }

  listShares({ server, userId }: Account, remoteId: string): Share[] {
    return this.#db
      .prepare('SELECT * FROM team_shares WHERE server = ? AND user_id = ? AND remote_id = ?')
      .all(server, userId, remoteId)
      .map(toShare);
  }

  /** Sharing the item again starts from the beginning. */
  markWithdrawn({ server, userId }: Account, share: Share): void {
    this.#db
      .prepare(
        `UPDATE team_shares SET pushed = 0, state = ?
         WHERE server = ? AND user_id = ? AND remote_id = ? AND kind = ? AND id = ?`,
      )
      .run(
        WITHDRAWN + new Date().toISOString(),
        server,
        userId,
        share.remoteId,
        share.kind,
        share.id,
      );
  }

  getShare(account: Account, remoteId: string, kind: ShareKind, id: string): Share | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM team_shares
         WHERE server = ? AND user_id = ? AND remote_id = ? AND kind = ? AND id = ?`,
      )
      .get(account.server, account.userId, remoteId, kind, id);
    return row ? toShare(row) : null;
  }

  putShare({ server, userId }: Account, share: Share): void {
    this.#db
      .prepare(
        `INSERT INTO team_shares (server, user_id, remote_id, kind, id, pushed, state)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET pushed = max(pushed, excluded.pushed), state = excluded.state`,
      )
      .run(server, userId, share.remoteId, share.kind, share.id, share.pushed, share.state);
  }

  deleteShare({ server, userId }: Account, share: Share): void {
    this.#db
      .prepare(
        `DELETE FROM team_shares
         WHERE server = ? AND user_id = ? AND remote_id = ? AND kind = ? AND id = ?`,
      )
      .run(server, userId, share.remoteId, share.kind, share.id);
  }

  /** Messages after `seq` in the order in which they were stored. Never tool calls or output. */
  listMessagesAfter(
    sessionId: string,
    seq: number,
    limit: number,
  ): { readonly seq: number; readonly message: ConversationMessage }[] {
    return this.#db
      .prepare(
        `SELECT seq, id, session_id, type, timestamp, text FROM events
         WHERE session_id = ? AND seq > ? AND type IN ('message.user', 'message.assistant')
         ORDER BY seq LIMIT ?`,
      )
      .all(sessionId, seq, limit)
      .map((row) => ({
        seq: Number(row['seq']),
        message: ConversationMessageSchema.parse({
          id: row['id'],
          sessionId: row['session_id'],
          role: row['type'] === 'message.user' ? 'user' : 'assistant',
          text: row['text'],
          timestamp: row['timestamp'],
        }),
      }));
  }

  // --- Local copy -------------------------------------------------------------

  /** Replaces everything except messages, and drops the messages of sessions that are gone. */
  putContent(remoteId: string, content: TeamContent): void {
    this.#transaction(() => {
      const before = new Map(
        this.sessions(remoteId).map((s) => [`${s.owner_id} ${s.id}`, s.shared_at]),
      );
      this.#db
        .prepare("DELETE FROM team_items WHERE remote_id = ? AND kind <> 'activity'")
        .run(remoteId);
      this.#db
        .prepare("DELETE FROM team_texts WHERE remote_id = ? AND kind = 'memory'")
        .run(remoteId);
      for (const m of content.members) this.#putItem(remoteId, 'member', m.user_id, '', m);
      for (const t of content.tasks) this.#putItem(remoteId, 'task', '', t.key, t);
      for (const m of content.memories) {
        this.#putItem(remoteId, 'memory', m.owner_id, m.id, m);
        this.#putText(remoteId, 'memory', m.owner_id, m.id, {
          ordinal: 0,
          role: '',
          sent_at: m.created_at,
          body: `${m.title}\n${m.body}`,
        });
      }
      for (const s of content.sessions) {
        this.#putItem(remoteId, 'session', s.owner_id, s.id, s);
        const key = `${s.owner_id} ${s.id}`;
        // Shared again since: positions start over, so the old messages do not count.
        if (before.get(key) === s.shared_at) before.delete(key);
      }
      const drop = this.#db.prepare(
        `DELETE FROM team_texts
         WHERE remote_id = ? AND kind = 'session' AND owner_id = ? AND item_id = ?`,
      );
      for (const key of before.keys()) {
        const [owner = '', id = ''] = key.split(' ');
        drop.run(remoteId, owner, id);
      }
    });
    // What teammates withdrew must not stay readable in the write-ahead log.
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  putActivity(remoteId: string, activity: readonly TeamActivity[]): void {
    this.#transaction(() => {
      this.#db
        .prepare("DELETE FROM team_items WHERE remote_id = ? AND kind = 'activity'")
        .run(remoteId);
      for (const a of activity) this.#putItem(remoteId, 'activity', a.user_id, '', a);
    });
  }

  putMessages(remoteId: string, session: TeamSession, messages: readonly TeamMessage[]): void {
    this.#transaction(() => {
      for (const message of messages) {
        this.#putText(remoteId, 'session', session.owner_id, session.id, message);
      }
    });
  }

  lastOrdinal(remoteId: string, session: TeamSession): number {
    const row = this.#db
      .prepare(
        `SELECT max(ordinal) AS n FROM team_texts
         WHERE remote_id = ? AND kind = 'session' AND owner_id = ? AND item_id = ?`,
      )
      .get(remoteId, session.owner_id, session.id);
    return Number(row?.['n'] ?? 0);
  }

  markSynced(projectId: string, state: Pick<TeamLink, 'role' | 'version'>): void {
    this.#db
      .prepare('UPDATE team_links SET role = ?, version = ?, synced_at = ? WHERE project_id = ?')
      .run(state.role, state.version, new Date().toISOString(), projectId);
  }

  members(remoteId: string): TeamMember[] {
    return this.#items(remoteId, 'member').map((data) => TeamMemberSchema.parse(data));
  }

  sessions(remoteId: string): TeamSession[] {
    return this.#items(remoteId, 'session').map((data) => TeamSessionSchema.parse(data));
  }

  memories(remoteId: string): TeamMemory[] {
    return this.#items(remoteId, 'memory').map((data) => TeamMemorySchema.parse(data));
  }

  tasks(remoteId: string): TeamTask[] {
    return this.#items(remoteId, 'task').map((data) => TeamTaskSchema.parse(data));
  }

  activity(remoteId: string): TeamActivity[] {
    return this.#items(remoteId, 'activity').map((data) => TeamActivitySchema.parse(data));
  }

  messages(
    remoteId: string,
    ownerId: string,
    sessionId: string,
  ): Omit<TeamMessageHit, 'session'>[] {
    return this.#db
      .prepare(
        `SELECT role, sent_at, text FROM team_texts
         WHERE remote_id = ? AND kind = 'session' AND owner_id = ? AND item_id = ? ORDER BY ordinal`,
      )
      .all(remoteId, ownerId, sessionId)
      .map(toMessage);
  }

  searchMessages(
    remoteId: string,
    query: string,
    limit: number,
    mode?: MatchMode,
  ): TeamMessageHit[] {
    return this.#search(remoteId, 'session', query, limit, mode).map((row) => ({
      ...toMessage(row),
      session: TeamSessionSchema.parse(JSON.parse(String(row['data']))),
    }));
  }

  searchMemories(remoteId: string, query: string, limit: number, mode?: MatchMode): TeamMemory[] {
    return this.#search(remoteId, 'memory', query, limit, mode).map((row) =>
      TeamMemorySchema.parse(JSON.parse(String(row['data']))),
    );
  }

  // --- Requests of assistants ---------------------------------------------------

  request(projectId: string, action: TaskAction): string {
    const id = crypto.randomUUID();
    this.#db
      .prepare('DELETE FROM team_requests WHERE created_at < ?')
      .run(new Date(Date.now() - REQUEST_LIFETIME_MS).toISOString());
    this.#db
      .prepare("INSERT INTO team_requests VALUES (?, ?, ?, 'pending', NULL, ?)")
      .run(id, projectId, JSON.stringify(action), new Date().toISOString());
    return id;
  }

  /** Cheap enough to ask every second. */
  hasRequests(): boolean {
    return (
      this.#db.prepare("SELECT 1 FROM team_requests WHERE state = 'pending' LIMIT 1").get() !==
      undefined
    );
  }

  /** Hands each request to exactly one caller, even if several IDEs ask. */
  takeRequests(projectId: string): { readonly id: string; readonly action: TaskAction }[] {
    return this.#db
      .prepare(
        `UPDATE team_requests SET state = 'taken' WHERE project_id = ? AND state = 'pending'
         RETURNING id, action`,
      )
      .all(projectId)
      .map((row) => ({
        id: String(row['id']),
        action: TaskActionSchema.parse(JSON.parse(String(row['action']))),
      }));
  }

  answerRequest(id: string, outcome: TaskOutcome): void {
    this.#db
      .prepare("UPDATE team_requests SET state = 'done', outcome = ? WHERE id = ?")
      .run(JSON.stringify(outcome), id);
  }

  requestOutcome(id: string): TaskOutcome | null {
    const row = this.#db.prepare('SELECT outcome FROM team_requests WHERE id = ?').get(id);
    return typeof row?.['outcome'] === 'string'
      ? TaskOutcomeSchema.parse(JSON.parse(row['outcome']))
      : null;
  }

  /** Returns false if the request was already taken, so that it may still be carried out. */
  cancelRequest(id: string): boolean {
    return (
      this.#db.prepare("DELETE FROM team_requests WHERE id = ? AND state = 'pending'").run(id)
        .changes > 0
    );
  }

  // --- Internals ------------------------------------------------------------------

  /** Triggers do the rest, so that deleting or merging the project has the same effect. */
  #unlink(projectId: string): void {
    this.#db.prepare('DELETE FROM team_links WHERE project_id = ?').run(projectId);
  }

  #items(remoteId: string, kind: string): unknown[] {
    return this.#db
      .prepare('SELECT data FROM team_items WHERE remote_id = ? AND kind = ? ORDER BY rowid')
      .all(remoteId, kind)
      .map((row) => JSON.parse(String(row['data'])) as unknown);
  }

  #putItem(remoteId: string, kind: string, ownerId: string, id: string, data: object): void {
    this.#db
      .prepare('INSERT INTO team_items VALUES (?, ?, ?, ?, ?)')
      .run(remoteId, kind, ownerId, id, JSON.stringify(data));
  }

  #putText(
    remoteId: string,
    kind: 'session' | 'memory',
    ownerId: string,
    itemId: string,
    text: Pick<TeamMessage, 'ordinal' | 'sent_at' | 'body'> & { readonly role: string },
  ): void {
    this.#db
      .prepare(
        `INSERT INTO team_texts (remote_id, kind, owner_id, item_id, ordinal, role, sent_at, text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(remoteId, kind, ownerId, itemId, text.ordinal, text.role, text.sent_at, text.body);
  }

  #search(
    remoteId: string,
    kind: 'session' | 'memory',
    query: string,
    limit: number,
    mode?: MatchMode,
  ): Row[] {
    const match = toFtsQuery(query, mode);
    if (match === null) return [];
    return this.#db
      .prepare(
        `SELECT t.role, t.sent_at, t.text, i.data FROM team_texts_fts
         JOIN team_texts t ON t.seq = team_texts_fts.rowid
         JOIN team_items i ON i.remote_id = t.remote_id AND i.kind = t.kind
           AND i.owner_id = t.owner_id AND i.id = t.item_id
         WHERE team_texts_fts MATCH ? AND t.remote_id = ? AND t.kind = ?
         ORDER BY bm25(team_texts_fts), t.sent_at DESC LIMIT ?`,
      )
      .all(match, remoteId, kind, limit);
  }
}

function toLink(row: Row): TeamLink {
  const text = (column: string): string => String(row[column]);
  return {
    projectId: text('project_id'),
    server: text('server'),
    userId: text('user_id'),
    workspaceId: text('workspace_id'),
    workspaceName: text('workspace_name'),
    remoteId: text('remote_id'),
    remoteName: text('remote_name'),
    role: TeamRoleSchema.parse(row['role']),
    shareActivity: row['share_activity'] === 1,
    version: row['version'] === null ? null : text('version'),
    syncedAt: row['synced_at'] === null ? null : text('synced_at'),
  };
}

function toShare(row: Row): Share {
  return {
    remoteId: String(row['remote_id']),
    kind: row['kind'] as ShareKind, // Limited by a CHECK constraint.
    id: String(row['id']),
    pushed: Number(row['pushed']),
    state: String(row['state']),
  };
}

function toMessage(row: Row): Omit<TeamMessageHit, 'session'> {
  return {
    role: row['role'] === 'user' ? 'user' : 'assistant',
    sentAt: String(row['sent_at']),
    text: String(row['text']),
  };
}
