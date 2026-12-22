# Feasibility findings

Investigated 2026-12-22 on Windows 11. Each finding is marked **Verified** (observed here),
**Documented** (official documentation, not exercised) or **Assumed**.

## Environment

| Item        | Finding                                    |
| ----------- | ------------------------------------------ |
| Node.js     | Verified: 24.21.0 (22 LTS not installed)   |
| pnpm        | Verified: 10.34.5                          |
| Claude Code | Verified: CLI 2.1.197; VS Code ext 2.1.355 |
| Codex CLI   | Verified: 0.163.0                          |
| VS Code     | Verified: 1.151.1                          |
| Antigravity | Verified: app and IDE data present         |

## SQLite and extension host

Verified by running a probe in each application's embedded Node.js:

| Runtime         | Electron | Node.js | Module ABI | SQLite | FTS5 |
| --------------- | -------- | ------- | ---------- | ------ | ---- |
| System Node.js  | -        | 24.21.0 | 137        | 3.53.4 | yes  |
| VS Code         | 43.8.13  | 24.22.3 | 148        | 3.54.1 | yes  |
| Antigravity IDE | 39.2.3   | 22.21.1 | 140        | 3.50.4 | yes  |

- Verified: the CLI e2e suite also passes on Antigravity's Node.js 22.
- Verified: Node.js 22 prints an `ExperimentalWarning` for `node:sqlite`; it is harmless.
- Documented: `node:sqlite` needs no flag since 22.13; the `timeout` option we use needs 22.16. The
  Node.js 22 documentation labels it "1.1 - Active development". It does not mention FTS5, hence
  the probes.
- Verified: `node:sqlite` with FTS5 also loads in the extension host of both, VS Code 1.151.1 and
  Antigravity IDE (based on VS Code 1.107.0).
- Verified: in both, the extension activates, its webview renders, and its MCP server answers when run
  by the IDE's binary in Node.js mode.
- Verified: both IDEs may report an opened folder by its Windows short name, unlike the assistants.
- Assumed: macOS and Linux behave alike. CI is configured for both but has not run yet.

## Claude Code transcripts

- Documented and verified: sessions are `~/.claude/projects/<encoded cwd>/<session id>.jsonl`, or
  under `CLAUDE_CONFIG_DIR`. Every non-alphanumeric character of the path becomes `-`; names over
  200 characters are truncated and hashed. The encoding is lossy, so we confirm the `cwd` field.
- Documented: "The entry format is internal to Claude Code and changes between versions, so scripts
  that parse these files directly can break on any release." **This is the main risk of the
  integration.** We validate only the fields used, skip and count the rest, and isolate the format
  in `packages/adapters/src/claude`.
- Verified on one session: `user` and `assistant` records carry `uuid`, `timestamp`, `cwd`,
  `gitBranch`, `version`, `isSidechain` and `message`; content blocks are `text`, `thinking`,
  `tool_use` and `tool_result`; titles are `ai-title` records. Many other record types exist and
  are ignored. Subagents have files under `<session id>/subagents/`.
- Verified: the file grew by whole lines during the session, so a byte offset is a usable cursor.
- Assumed: `isMeta`, `isCompactSummary` and `custom-title` / `customTitle`. They did not occur in
  the inspected session. If wrong, injected text would be stored as user text, or a title missed.
- Documented: transcripts are deleted after 30 days by default (`cleanupPeriodDays`). Older history
  cannot be recovered, so import early.

### Alternatives considered

- **Agent SDK** (`listSessions`, `getSessionMessages`): documented, but messages have no timestamp,
  which our contracts require. Reconsider if that changes, as it would remove the format risk.
- **`/export`**: human-readable text only.
- **OpenTelemetry or a proxy**: intrusive, and no history.

## Incremental capture and hooks

- Verified: resuming from a stored offset, against synthetic transcripts and the live session.
- Documented: hooks receive JSON with `session_id`, `transcript_path` and `cwd` on stdin. Useful
  events are `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact` and `SessionEnd`; there are
  about 35 in total.
- Documented, but read only in summarized form: the transcript is written asynchronously and may lag
  when a hook fires, and `SessionEnd` hooks have a default budget of 1.5 s. Because we resume from
  an offset, late lines are picked up by the next hook or `sync`.
- Verified (Claude Code 2.1.197, Windows, `claude -p`): an async `Stop` hook ran ContextMesh. It ignored
  a session that had not been imported and, once it was, captured a resumed turn including the final
  assistant message, without `sync`. Other hook events have not been exercised.

## Codex

- Verified: sessions are `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`. The first record,
  `session_meta`, has the working directory, Git branch and version. The official documentation we read
  does not describe this layout.
- Documented: "the transcript format isn't a stable interface". Same risk as for Claude Code.
- Verified on 48 files from versions 0.151 to 0.169: `event_msg` / `item_completed` records contain each
  finished message, command and file change with a stable id. `response_item` records repeat them along
  with injected instructions, so they are ignored.
- Verified: 33 of the 48 files were subagent threads, some with a copy of their parent's history. They
  are excluded.
- Codex also keeps SQLite projections of this data. They are internal and versioned by file name.
- Documented alternative: `codex app-server` offers `thread/list` and `thread/read`. It is marked
  experimental and needs a running process, but is worth reconsidering if the files change.
- Documented: hooks receive `session_id`, `transcript_path` and `cwd`, and must be approved with
  `/hooks`. **Not verified** with ContextMesh.

## Antigravity

- Documented for hooks: the transcript is
  `<app data>/brain/<conversation>/.system_generated/logs/transcript.jsonl`, where the app data directory
  is `~/.gemini/antigravity`, `antigravity-ide` or `antigravity-cli`. Its schema is not documented.
- Verified on 75 transcripts of the app and IDE: one step per line, with `step_index`, `source`, `type`,
  `status` and `created_at`. Step indexes sometimes repeat, so event ids also hash the record.
- **Limitation: the transcript does not name its workspace.** The user states the project on import, and
  the import is refused if the transcript's file paths all lie elsewhere. For 6 of 75 transcripts there
  was no path to check. The workspace appears to be in the conversation databases, but inside
  undocumented binary data, which we do not parse.
- **Limitation:** in the app, 56 of 75 conversations had no transcript, only `.pb` or `.db` files. They
  cannot be imported.
- Documented: hooks receive `conversationId`, `transcriptPath` and `workspacePaths`. **Not verified.**
- Assumed: the CLI's directory has the same structure. It was not installed.

## Cross-assistant continuity

Verified live on 2026-12-22 with a made-up fact, a scratch project and a temporary database:

1. Claude Code 2.1.197 was told the name of a queue and the reason for it. The session was imported.
2. Codex 0.163.0 found both over MCP, named Claude Code as the source, and created a handoff.
3. A new Claude Code session resumed that handoff and listed the sessions of both assistants.

Codex ran MCP tools non-interactively with approval preset for the test. Antigravity as an MCP client
is documented but was **not verified**.

## Supabase

- Documented: publishable keys are "safe to expose online", because they reach "only what Row Level
  Security allows". Secret keys must never be in an application.
- Documented: redirect addresses may use custom schemes. The examples are mobile apps, and `vscode://` is
  not mentioned, so this is **not verified**.
- Documented: existing projects grant everything on new tables in `public` to anonymous callers, and
  Supabase is changing that default. The migration revokes it either way, which is tested.
- Documented: the free plan has 500 MB, 50,000 monthly users, two active projects, and pauses projects
  after a week without use.
- Verified in Postgres compiled to WebAssembly (PGlite): the schema, all functions and policies. PGlite has
  a single connection, so behaviour under truly simultaneous access rests on Postgres' documented locking.
- Verified in both IDEs: secret storage, the return from the browser, and invitation links, as far as the
  extension's side is concerned. The URI schemes are `vscode` and `antigravity-ide`.
- **Not verified:** a hosted project, signing in with GitHub, and the operating system opening the links.

## Privacy and security

- Documented: transcripts are plain text protected only by file permissions, and contain anything
  tools read, including `.env` files. This motivates redaction and omitting tool output.
- During the investigation, one real transcript was read: that of the session developing this
  project. Its structure was inspected, and it was ingested into an in-memory database that printed
  counts only. With the user's approval it was later imported into the local database. The hook test
  used a disposable session.
- In Phase 2, all Codex and Antigravity transcripts were processed by scripts that printed only field
  names, types and counts. One script also printed some file paths, which Codex uses as field names.
  The adapters were then run over 90 sessions in memory: 0 invalid records, 0 duplicate ids.
