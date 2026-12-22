# Architecture

```text
 agent transcripts       packages/adapters      packages/core           packages/storage
 Claude Code, Codex, ──► AgentAdapter ────────► IngestionEngine ──────► ContextStore
 Antigravity (JSONL)     parse, validate,       authorize, resolve      SQLite + FTS5
                         normalize              project, redact, limit  events, memories
                                                      │                      ▲
                                                packages/security            │
                                                (Redactor) ◄──────── packages/memory
                                                                     retrieval, knowledge,
 assistants ◄── MCP over stdio ── apps/mcp-server ─────────────────► handoffs
```

`packages/contracts` holds the versioned Zod schemas everything shares. `apps/cli`,
`apps/mcp-server` and `apps/extension` wire the parts together; `apps/webview` is the extension's
interface. Adapters and storage do
not know each other, and only core depends on both.

`packages/collaboration` talks to an optional team server, whose schema is in `supabase/`:

```text
 MCP server ──► SQLite ◄──► extension (TeamSync) ◄── HTTPS ──► Supabase (functions, RLS)
 offline        copy of the team's data,                       Postgres
                requests of assistants
```

## Decisions

### Built-in `node:sqlite`

Verified, with FTS5, in Node.js 24, VS Code and Antigravity. Native modules such as
`better-sqlite3` would need a binary per platform _and_ per Electron ABI (three different ABIs on
the development machine alone); WASM builds lack simple multi-process file locking. The cost is an
API that Node.js 22 still labels as under active development. Only `ContextStore` uses it, so it can
be replaced.

### Adapter-owned, opaque cursors

`readEvents(ref, cursor)` returns batches, each with the cursor that follows it. Storage never
interprets the cursor, so an agent that stores conversations in a database rather than a log can fit
the same interface. For Claude Code it is a byte offset and a fingerprint of the preceding 1 KiB;
if that no longer matches, the transcript is read again from the start.

### Deterministic event ids

An event id is a hash of agent, session, record UUID and block index. Together with
`ON CONFLICT DO NOTHING` this makes repeated, concurrent or restarted imports idempotent. Events
and their cursor are committed in one transaction, so a crash cannot skip data.

Consequences: a record edited in place keeps its first imported version, and a forked session
stores its copied history separately.

### Project identity

In order: explicit mapping, normalized remote (`origin`, or the only one), Git common directory,
path. Remotes are evidence, not proof: forks differ, repositories are renamed, and several remotes
without an `origin` are ambiguous (treated as local). Mappings correct these cases. A stored session
changes project only through a mapping, so deleting a checkout does not reassign its history.

Paths are compared in canonical form (`canonicalPath`), because an IDE may open a folder through a link
or a Windows short name while the assistant records the real path.

A directory's identity changes when it first gets a Git repository or remote. Its older sessions and
memories stay with the former project until the user accepts the extension's offer to combine the two.
On the command line, `map` followed by `sync` moves the sessions but not the memories.

### Project isolation

`ContextStore.search` requires a project id. There is deliberately no cross-project variant.

### Ranking

BM25, raised by up to 50% for recent events. Every whitespace-separated term must match. There is
no stemming, synonym or semantic matching. Results include provenance.

### Concurrency

WAL mode, `BEGIN IMMEDIATE` and a 10 s busy timeout. Migrations re-check the version under the write
lock, so several processes may start against a new database at once (covered by an e2e test).

### One MCP server per project

The server is bound to `--path` when it starts, and no tool accepts a project. An assistant, or text
that manipulates it, therefore cannot reach another project's history. The cost is one configuration
entry per project. Before answering, the server ingests new messages of already imported sessions
(at most every 5 s), so no daemon or hook is needed for assistants to see each other's work.

### Memories are written by assistants, not extracted

Knowledge is saved only when an assistant calls `save_memory` or `create_handoff`. Extracting it from
transcripts would need an LLM. Ids derive from the content, so repeating a memory has no effect. There
is no update; delete the old memory with the CLI and save a new one. A handoff is a memory of kind
`handoff` with a structured body.

### Retrieval

`search_memory` first returns results containing every term, then fills up with partial matches,
because assistants tend to send phrases. Saved knowledge and conversations are separate lists.

### MCP SDK 2.x

`@modelcontextprotocol/server` 2.x is the maintained line; `@modelcontextprotocol/sdk` 1.x only gets
fixes. Clients of the older 2025 protocol are still served.

### Extension host and webview

The webview only displays data and sends requests, which the host validates with the Zod schemas in
`apps/webview/src/protocol.ts`. Anything that imports, deletes or edits an assistant's configuration is
confirmed by the host in a native dialog, so a manipulated webview cannot do it silently. `Backend`
does not import `vscode` and is tested without an IDE.

### The extension's MCP server

Assistants start the IDE's own binary in Node.js mode, so users need no Node.js. The server is one
bundled file, copied to the extension's global storage, because the extension's directory changes with
each version and would break the configured path.

### Only the extension is online

The extension keeps a local copy of what teammates shared, and the MCP server reads that copy. When an
assistant claims a task, the MCP server writes a request to the database and the extension carries it out
within about a second. So the login is only in the IDE's secret storage, assistants keep working offline,
and a manipulated assistant has no way to the server except claiming and releasing tasks. The cost is that
an IDE has to be open.

### What the database itself enforces

The REST interface reaches the tables directly, so checks in the client or in functions are not enough.
Policies decide who can read and write. Constraints and triggers do the rest: they limit sizes and
numbers, correct times from the future, take names from the confirmed GitHub identity, and remember what
an owner removed. Transactions that share something hold the author's membership, so that nothing is left
behind when someone leaves at the same moment.

### Sharing is a state, and sync makes the server agree

`visibility` on a session or memory records consent. `team_shares` records what is on the server. Sync
sends what is shared and deletes what is not any more, so withdrawing also works after a crash, after being
offline, or after the project was deleted. Triggers make things private again whenever the project or team
they were shared with changes, whatever code path causes it.

### Database functions instead of table access

Membership, invitations, projects and tasks change only through functions that check the caller. This makes
operations atomic: two people cannot both claim a task. Reading and shared content rely on Row Level
Security, which also protects direct access to the tables.

### Polling instead of Realtime

Clients ask every 15 seconds with a version number and get content only if it changed. Supabase Realtime
would be faster, but cannot be tested without a hosted project or Docker. It could later trigger the same
sync.

### CLI in `apps/cli`

Added to the proposed structure, since Phase 1 requires a CLI. It is a development tool. Packages
are compiled with `tsc`; esbuild bundles the extension and its MCP server, and Vite the webview.

## Adding an agent

Implement `AgentAdapter` (`packages/adapters/src/types.ts`), declare honest capabilities, and
register it in the CLI, MCP server and extension (including its file in `connections.ts`). Contracts and storage need no change, as agent ids are open slugs.
