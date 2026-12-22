export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** Append-only. Never edit a released migration; add a new one. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
CREATE TABLE projects (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  identity_kind TEXT NOT NULL,
  identity_key  TEXT NOT NULL,
  UNIQUE (identity_kind, identity_key)
) STRICT;

CREATE TABLE project_mappings (
  path_key   TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE repositories (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  root_path  TEXT NOT NULL,
  remote_key TEXT
) STRICT;
CREATE INDEX repositories_project ON repositories(project_id);

CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,
  agent_id          TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title             TEXT,
  cwd               TEXT NOT NULL,
  git_branch        TEXT,
  agent_version     TEXT,
  started_at        TEXT,
  updated_at        TEXT,
  owner_id          TEXT NOT NULL,
  visibility        TEXT NOT NULL CHECK (visibility IN ('private', 'workspace')),
  UNIQUE (agent_id, native_session_id)
) STRICT;
CREATE INDEX sessions_project_updated ON sessions(project_id, updated_at DESC);

-- Where ingestion of a session left off. The cursor is opaque to storage.
CREATE TABLE ingestion_checkpoints (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  source_path TEXT NOT NULL,
  cursor      TEXT NOT NULL
) STRICT;

CREATE TABLE ingestion_runs (
  id          INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  finished_at TEXT NOT NULL,
  inserted    INTEGER NOT NULL,
  duplicates  INTEGER NOT NULL,
  malformed   INTEGER NOT NULL,
  ignored     INTEGER NOT NULL,
  redactions  INTEGER NOT NULL
) STRICT;
CREATE INDEX ingestion_runs_session ON ingestion_runs(session_id);

CREATE TABLE events (
  seq             INTEGER PRIMARY KEY,
  id              TEXT NOT NULL UNIQUE,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type            TEXT NOT NULL,
  timestamp       TEXT NOT NULL,
  source_position INTEGER NOT NULL,
  block_index     INTEGER NOT NULL,
  text            TEXT NOT NULL,
  file_paths      TEXT NOT NULL,
  -- Complete event contract, without the text that is already stored above.
  body            TEXT NOT NULL
) STRICT;
CREATE INDEX events_session_order ON events(session_id, source_position, block_index);

CREATE VIRTUAL TABLE events_fts USING fts5(
  text, file_paths, content='events', content_rowid='seq', tokenize='unicode61'
);
-- Overwrite deleted terms instead of leaving them in the index until a merge.
INSERT INTO events_fts(events_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER events_fts_insert AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, file_paths) VALUES (new.seq, new.text, new.file_paths);
END;
CREATE TRIGGER events_fts_delete AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, file_paths)
  VALUES ('delete', old.seq, old.text, old.file_paths);
END;
`,
  },
  {
    version: 2,
    name: 'memories',
    sql: `
CREATE TABLE memories (
  seq        INTEGER PRIMARY KEY,
  id         TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  owner_id   TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'workspace'))
) STRICT;
CREATE INDEX memories_project_created ON memories(project_id, created_at DESC);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  title, body, content='memories', content_rowid='seq', tokenize='unicode61'
);
INSERT INTO memories_fts(memories_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
END;
CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, body)
  VALUES ('delete', old.seq, old.title, old.body);
END;
`,
  },
  {
    version: 3,
    name: 'team',
    sql: `
-- Connects a local project with a project on a team server, for one account.
CREATE TABLE team_links (
  project_id     TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  server         TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  workspace_id   TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  remote_id      TEXT NOT NULL,
  remote_name    TEXT NOT NULL,
  role           TEXT NOT NULL,
  share_activity INTEGER NOT NULL DEFAULT 0,
  version        TEXT,
  synced_at      TEXT
) STRICT;

-- What is on the server because of us. Deliberately without foreign keys: a row whose session or
-- memory is gone, or no longer shared, means that the server's copy still has to be deleted.
CREATE TABLE team_shares (
  server    TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('session', 'memory', 'activity')),
  id        TEXT NOT NULL,
  -- Last event sent, as events.seq.
  pushed    INTEGER NOT NULL DEFAULT 0,
  -- Metadata as last sent, to notice changes.
  state     TEXT NOT NULL,
  PRIMARY KEY (server, user_id, remote_id, kind, id)
) STRICT;

ALTER TABLE memories ADD COLUMN workspace_wide INTEGER NOT NULL DEFAULT 0;

-- Sharing is agreed to for one project and one team. Whatever changes that makes things private.
CREATE TRIGGER sessions_moved AFTER UPDATE OF project_id ON sessions
WHEN new.project_id <> old.project_id BEGIN
  UPDATE sessions SET visibility = 'private' WHERE id = new.id;
END;
CREATE TRIGGER memories_moved AFTER UPDATE OF project_id ON memories
WHEN new.project_id <> old.project_id BEGIN
  UPDATE memories SET visibility = 'private', workspace_wide = 0 WHERE id = new.id;
END;

-- Local copy of what teammates shared.
CREATE TABLE team_items (
  remote_id TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('member', 'session', 'memory', 'task', 'activity')),
  owner_id  TEXT NOT NULL,
  id        TEXT NOT NULL,
  data      TEXT NOT NULL,
  PRIMARY KEY (remote_id, kind, owner_id, id)
) STRICT;

CREATE TABLE team_texts (
  seq       INTEGER PRIMARY KEY,
  remote_id TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('session', 'memory')),
  owner_id  TEXT NOT NULL,
  item_id   TEXT NOT NULL,
  ordinal   INTEGER NOT NULL,
  role      TEXT NOT NULL,
  sent_at   TEXT NOT NULL,
  text      TEXT NOT NULL,
  UNIQUE (remote_id, kind, owner_id, item_id, ordinal)
) STRICT;

CREATE VIRTUAL TABLE team_texts_fts USING fts5(
  text, content='team_texts', content_rowid='seq', tokenize='unicode61'
);
INSERT INTO team_texts_fts(team_texts_fts, rank) VALUES ('secure-delete', 1);
CREATE TRIGGER team_texts_fts_insert AFTER INSERT ON team_texts BEGIN
  INSERT INTO team_texts_fts(rowid, text) VALUES (new.seq, new.text);
END;
CREATE TRIGGER team_texts_fts_delete AFTER DELETE ON team_texts BEGIN
  INSERT INTO team_texts_fts(team_texts_fts, rowid, text) VALUES ('delete', old.seq, old.text);
END;

-- Requests of assistants, answered by the IDE.
CREATE TABLE team_requests (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  action     TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('pending', 'taken', 'done')),
  outcome    TEXT,
  created_at TEXT NOT NULL
) STRICT;
-- Also runs when a project is deleted or merged into another one.
CREATE TRIGGER team_unlinked AFTER DELETE ON team_links BEGIN
  UPDATE sessions SET visibility = 'private' WHERE project_id = old.project_id;
  UPDATE memories SET visibility = 'private', workspace_wide = 0 WHERE project_id = old.project_id;
  DELETE FROM team_items WHERE remote_id NOT IN (SELECT remote_id FROM team_links);
  DELETE FROM team_texts WHERE remote_id NOT IN (SELECT remote_id FROM team_links);
END;

CREATE INDEX team_requests_open ON team_requests(project_id, state);
`,
  },
  {
    version: 4,
    name: 'faster-overviews',
    sql: `
-- Counts messages and finds the first and last without reading their text.
CREATE INDEX events_session_type ON events(session_id, type, source_position, block_index);
CREATE INDEX events_files ON events(session_id, timestamp) WHERE file_paths <> '';
`,
  },
];
