# Implementation status

Phases 1 to 4 are complete. Phase 5 is implemented and awaiting review. Nothing has been published.

## Phase 5

| Goal                       | Status | Evidence                                                                   |
| -------------------------- | ------ | -------------------------------------------------------------------------- |
| Security hardening         | Met    | Review by a separate agent; its findings fixed, with tests                 |
| Offline synchronization    | Met    | `team.test.ts`, `team-safety.test.ts`                                      |
| Performance                | Met    | Measured, see below                                                        |
| Cross-platform             | Partly | CI passes on Windows and Linux. On macOS two tests failed, since corrected |
| Packaging and distribution | Partly | VSIX with licence notices is built. Not installed or published             |
| Documentation              | Met    | Setup, security, architecture and [release](RELEASING.md) guide            |

The review was done by an AI agent, not by a professional auditor. Its serious findings were: a program
named `git.exe` in a repository was started on Windows; removed members could return with an open
invitation; and one member could stop everyone's updates with malformed data. Findings that were accepted
instead of fixed are listed in [SECURITY.md](SECURITY.md).

Milliseconds with 200,000 made-up events, on the development computer:

| Operation                         | Before | After |
| --------------------------------- | -----: | ----: |
| Context for an assistant          |    788 |    24 |
| Recent files                      |    807 |    22 |
| Timeline of 200 conversations     |    429 |    51 |
| Search with a typical question    |      - |    22 |
| Search with two very common words |      - |   225 |

A search for eight very common words takes about a second. In a last run everything took two to three
times as long, including unchanged code, probably because the computer was busier. The database was 350 MB in size.

Limitations:

- The Supabase schema was corrected in place, because no team server is known to exist. Someone who ran
  an earlier version of the migration needs a new Supabase project.
- One person can share up to 1,000 conversations of 20,000 messages and 2,000 memories per project. Later
  messages of a longer conversation are not shared.
- Something an owner removed cannot be shared with that project again, even if it was a mistake.
- `pnpm audit` reports no known vulnerabilities in what is shipped, and two moderate ones in the
  packaging tool.

## Phase 4

"Rules" is `rules.test.ts`, which attacks the Supabase schema in real Postgres (PGlite). "Team" is
`team.test.ts`: several developers with their own database, against the same schema. "IDE suite" lets VS
Code and Antigravity work as two developers on one server.

| Goal                        | Status | Evidence                                                  |
| --------------------------- | ------ | --------------------------------------------------------- |
| Supabase configured         | Partly | Schema tested. No hosted project has been set up          |
| Authentication              | Partly | IDE suite, with an imitated login server. Not with GitHub |
| Workspaces and invitations  | Met    | Rules; Team; IDE suite                                    |
| Membership and permissions  | Met    | Rules: roles, restricted projects, last owner             |
| Shared memory               | Met    | Rules; Team; IDE suite                                    |
| Live developer activity     | Met    | Team. Updated every 15 seconds, not through Realtime      |
| Conversation sharing        | Met    | Team: consent, later messages, withdrawal; IDE suite      |
| Task ownership              | Met    | Rules; Team; IDE suite, through both MCP servers          |
| Cross-project collaboration | Met    | Team: knowledge shared with the whole workspace           |

"Partly" is the important limit of this phase: the parts of Supabase in front of the database (login,
REST interface) were imitated by `tests/support/fake-supabase.ts`.

Limitations:

- Tasks can be claimed by assistants only while an IDE is open in the project and signed in.
- `check_conflicts` compares uncommitted files of people who share their activity. It does not know about
  commits that were not merged yet.
- Losing access deletes the local copy at the next connection. Someone who stays offline keeps it.
- Names of members are their GitHub logins when they joined, and do not follow later changes.
- Shared content is not encrypted end to end.
- Task claims do not expire. Workspace owners can release them.
- At most the 500 latest conversations and tasks and 1,000 memories per project are fetched.

## Phase 3

"IDE suite" is `pnpm test:ide`, run in VS Code 1.151.1 and Antigravity IDE 2.9 on Windows.

| Goal                        | Status | Evidence                                               |
| --------------------------- | ------ | ------------------------------------------------------ |
| VS Code extension           | Met    | IDE suite; packaged as a VSIX                          |
| React webviews              | Met    | IDE suite (sidebar renders); inspected in a browser    |
| Memory and session explorer | Met    | `backend.test.ts`; inspected in a browser              |
| Agent configuration         | Met    | `connections.test.ts`; IDE suite. See below            |
| Project management          | Met    | `backend.test.ts`, `store.test.ts`                     |
| Privacy controls            | Met    | `backend.test.ts`                                      |
| Antigravity compatibility   | Partly | Extension: IDE suite. Its assistant as client: not yet |

Agent configuration: the IDE suite starts the server from the `.mcp.json` the extension wrote. The
Codex and Antigravity files follow their documentation and are tested for content, but those assistants
have not been started with a file written by the extension.

Limitations:

- The React components have no automated tests of their own.
- The VSIX has been built but not installed; the IDE suite loads the extension from its folder.
- VS Code and Antigravity share one database. After an update that changes its schema, an older version
  in the other IDE refuses to start and says so.
- Both IDEs write their own path to the same project file. The one that did not write it offers
  "Update", although the existing entry works.
- Remote folders (SSH, WSL, containers) and untrusted workspaces are not supported.

## Phase 2

| Goal                                  | Status | Evidence                                              |
| ------------------------------------- | ------ | ----------------------------------------------------- |
| Codex integration                     | Met    | `codex.test.ts`; 15 real sessions, counts only        |
| Antigravity investigated, implemented | Partly | `antigravity.test.ts`; 75 real transcripts. See below |
| MCP server                            | Met    | `mcp.test.ts`, with a real client over stdio          |
| Context retrieval                     | Met    | `project-memory.test.ts`, `mcp.test.ts`               |
| Cross-agent handoffs                  | Met    | `mcp.test.ts`; live                                   |
| Continuity between assistants         | Met    | Live: Claude Code to Codex and back                   |

"Partly": conversations without a transcript file cannot be imported, the user has to state the project,
and Antigravity as an MCP client has not been verified.

## Phase 1 acceptance criteria

| Criterion                                      | Status | Evidence                                   |
| ---------------------------------------------- | ------ | ------------------------------------------ |
| Installs, builds, type checks and lints        | Met    | `pnpm check` on Windows                    |
| Automated tests pass                           | Met    | Unit and e2e suites, Windows               |
| Sessions discovered through verified mechanism | Met    | Documented path; real installation         |
| Authorized conversation imported locally       | Met    | One real session, with the user's approval |
| Incremental ingestion demonstrated             | Met    | Offset resume; live `Stop` hook            |
| Events normalized and persisted                | Met    | `ingestion.test.ts`, `store.test.ts`       |
| Repeated imports create no duplicates          | Met    | Also concurrently, in `cli.test.ts`        |
| Search by project and keyword                  | Met    | `store.test.ts`, `cli.test.ts`             |
| Project isolation tested                       | Met    | `store.test.ts`, `ingestion.test.ts`       |
| Redaction tested                               | Met    | `redactor.test.ts`, `ingestion.test.ts`    |
| Malformed records handled                      | Met    | `claude.test.ts`, `ingestion.test.ts`      |
| No data leaves the machine                     | Met    | No network code; lint rule. See below      |
| Setup and usage documented                     | Met    | `README.md`                                |

Since Phase 2, connected assistants send what they retrieve to their model provider. See
[SECURITY.md](SECURITY.md).

## Not verified

- macOS: two tests assumed other paths and failed in CI. Corrected, not run there again yet.
- Codex and Antigravity hooks, and Claude Code hook events other than `Stop`.
- Antigravity as an MCP client, and data of the Antigravity CLI.

Agent limitations are listed in [AGENT_INTEGRATIONS.md](AGENT_INTEGRATIONS.md).
