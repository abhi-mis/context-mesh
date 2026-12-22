# Security and privacy

## Guarantees

| Property                     | Mechanism                                                         |
| ---------------------------- | ----------------------------------------------------------------- |
| Uploads nothing by itself    | Without a team server and items you shared, nothing is sent       |
| CLI and MCP server offline   | ESLint allows network code in one package, used by the extension  |
| Only authorized reads        | Import by id, within a directory confirmed by the recorded `cwd`  |
| Hooks do not widen consent   | Unknown sessions are ignored; paths are confined                  |
| Private by default           | Every session is stored with `private` visibility                 |
| Projects do not mix          | Search requires a project; an MCP server serves only one          |
| Content does not reach logs  | Reports contain counts and positions; parser errors are masked    |
| Webview cannot send data out | Its content security policy allows no connections, only own files |
| Deletion removes the content | `secure_delete` for tables and index, then the WAL is truncated   |

Discovery lists file names, sizes and dates. For Codex it also reads the first record of each file,
which holds session metadata. Git runs without a shell, from the directories in `PATH` only: a `git.exe`
inside a repository is never started, and neither is a file system monitor its configuration names.
Session and project deletion never touches the agent's own files.

## IDE extension

- Importing, deleting and changing an assistant's configuration each need confirmation in a native dialog.
- Connecting an assistant edits one file in the project: `.mcp.json`, `.codex/config.toml` or
  `.agents/mcp_config.json`. Only the `contextmesh` entry is added, updated or removed, and one you added
  by hand is left alone. A file or folder that links to a place outside the project is refused. **The entry contains paths of your computer; do not commit it.**
- Storing tool output, and deleting old conversations automatically, are confirmed when turned on in the
  ContextMesh view.
- Its settings can only be changed for the user, not by a repository's workspace settings.
- It does not run in workspaces you have not trusted.
- Checking which Antigravity conversations belong to a folder reads their file paths, on request, and
  stores nothing.

## Teams

- **Consent is per item.** Every conversation and memory is private until you share it in a dialog that
  names the server and audience. Assistants cannot share anything. They can claim tasks, which shows the
  task's key and title, the assistant and your branch to the team.
- Only messages are uploaded, never tool calls or their output, after another redaction.
- Consent, the connected project and the account are checked again before everything that is sent.
- Withdrawing deletes the server's copy, and teammates' copies when their IDE next connects. It cannot
  undo that someone, or their assistant's provider, has read it. Only the account that shared something
  can withdraw it. If another one is signed in, ContextMesh says that a copy is still on the server.
- Workspace owners can remove anything shared. Its author then cannot share it with that project again.
- Row Level Security and checked functions limit access to members of the workspace and, for restricted
  projects, to chosen people. Anonymous access is not possible. Tests try to get around the rules.
- Invitation tokens are random, expire, are limited in number and can be revoked. The server stores only
  their hash. Whoever has a valid link can join. Removing or demoting someone, and the departure of an
  owner, cancel all open invitations, so that nobody returns with a link they know.
- The team sees the GitHub login that the server confirmed, not a name people can choose.
- The server limits the size and number of what one person can store, and does not accept times in the
  future. A client leaves out items it cannot read, so that one person cannot stop everyone's updates.
- The login uses PKCE and is kept in the IDE's secret storage. Secret keys are refused.
- **The administrator of the Supabase project can read everything on it.** Shared content is not
  encrypted end to end.
- **Teammates' text reaches your assistants**, so a malicious or compromised teammate can attempt prompt
  injection. It is marked with its author, but see below.

Accepted risks:

- A project is recognized by its Git address, which is written in the repository's own configuration. A
  prepared folder can therefore claim to be another project of yours, and assistants opened in it can
  read that project's memory. Only trust folders whose origin you know.
- Someone who connects a repository that a restricted project uses already is told that it exists.
- A member can store misleading content up to the limits, until an owner removes it and them.

## Assistants and their providers

**Whatever an assistant retrieves over MCP is sent to its model provider.** A conversation held with one
vendor's assistant can thus reach another vendor. Import only what every assistant you connect may see.
Requests to read tools may be approved automatically by your assistant, depending on its settings.

### Prompt injection

Stored conversations and memories can contain hostile text, such as a web page an assistant once
quoted. Another assistant may later read it. Mitigations:

- Every result carries a notice that it is reference data whose instructions must not be followed.
- Read tools cannot reach other projects, files or the network.
- Tool output, the likeliest carrier, is not stored by default.
- Write tools can only add memories. Review them with `memories` and remove them with `delete-memory`.

**This lowers the risk but does not remove it**: models can ignore the notice, and a manipulated
assistant can save a misleading memory. `createdBy` is reported by the client and not authenticated.

## Redaction is best effort

Before storage, text, tool inputs, file paths and titles are matched against patterns for private
keys, common vendor tokens, JWTs, authorization headers, credentials in URLs, secret command-line
flags and assignments to secret-looking names. Extra rules can be passed to `Redactor`.

**This cannot find every secret.** Known gaps include passwords in prose ("the password is
hunter2"), unquoted lower-case assignments without a digit, unknown token formats, and encoded
values. It can also redact harmless text. Personal data is not redacted.

## Residual risks

- The database is not encrypted. It is created with owner-only permissions on macOS and Linux; on
  Windows it relies on the user profile's access control. Any process running as you can read it.
- ContextMesh keeps content after Claude Code deletes its transcript (30 days by default). Use
  `prune` or the delete commands, or set a number of days in the extension. That is off by default and is
  applied, to all projects and without asking again, when the IDE starts and once a day while it runs.
- Deletion cannot reach backups, file system snapshots or SSD remnants. If another process is
  reading at that moment, the WAL is truncated by a later deletion or checkpoint instead.
- The copy of what teammates shared is in the same unencrypted database, and stays readable on the
  computer of someone who lost access until their IDE connects again.
