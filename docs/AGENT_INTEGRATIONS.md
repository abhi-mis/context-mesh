# Agent integrations

| Capability              | Claude Code  | Codex        | Antigravity               |
| ----------------------- | ------------ | ------------ | ------------------------- |
| Detection               | yes          | yes          | yes, without version      |
| Session discovery       | by directory | by directory | all; project not recorded |
| Historical import       | yes          | yes          | if a transcript exists    |
| Incremental ingestion   | yes          | yes          | yes                       |
| Lifecycle notifications | yes (opt-in) | unverified   | unverified                |
| Subagent transcripts    | no           | no           | no                        |
| Uses ContextMesh (MCP)  | verified     | verified     | unverified                |

For all of them, model reasoning, images, injected context and tool output are not stored (tool output
can be enabled with `--include-tool-output`).

Files the extension writes when you connect an assistant, all in the project:

| Assistant   | File                      | Afterwards                                      |
| ----------- | ------------------------- | ----------------------------------------------- |
| Claude Code | `.mcp.json`               | Asks you to approve the server (documented)     |
| Codex       | `.codex/config.toml`      | Only read in projects Codex trusts (documented) |
| Antigravity | `.agents/mcp_config.json` | Not available in Restricted Mode (documented)   |

## MCP tools

| Tool                  | Purpose                                                  |
| --------------------- | -------------------------------------------------------- |
| `get_project_context` | Latest handoff, knowledge, recent sessions and files     |
| `search_memory`       | Full-text search over knowledge and conversations        |
| `get_recent_sessions` | Imported sessions of all assistants                      |
| `get_session_history` | One conversation, in pages                               |
| `save_memory`         | Store a decision, fact, convention, fix, failure or task |
| `create_handoff`      | Record the state of unfinished work                      |
| `resume_handoff`      | Read the latest or a given handoff                       |

These need a [team](TEAM_SETUP.md). Changes are carried out by an IDE that is open in the project:

| Tool                | Purpose                                              |
| ------------------- | ---------------------------------------------------- |
| `get_team_activity` | Teammates' assistants, branches and changed files    |
| `get_active_tasks`  | Who has claimed what                                 |
| `claim_task`        | Tell the team that the user is working on a task     |
| `release_task`      | End a claim, as done or given up                     |
| `check_conflicts`   | Teammates with uncommitted changes in the same files |

The other tools include what teammates shared, marked with an `author`. See the
[README](../README.md#connect-your-assistants-by-hand) for configuration.

## Codex

`discover --path` includes sessions started in subdirectories. File changes are stored as paths, not
diffs. MCP calls made by Codex and thread names are not captured; sessions are listed by their first
message.

## Antigravity

```sh
pnpm cli discover --agent antigravity              # lists every conversation, whatever the project
pnpm cli import CONVERSATION_ID --path /path/to/project
```

You state the project, because Antigravity does not record it. The import is refused if the files used
in the conversation are all outside that directory. Conversations without a `transcript.jsonl` are not
listed.

## Claude Code

**Stored:** user and assistant text, tool calls (name, input up to 4,000 characters, file paths), and
the outcome of tool calls. Tool output is stored only with `--include-tool-output`. To add it to a
session that is already imported, delete the session and import it again.

**Not stored:** thinking, images, attachments, injected context, compaction summaries and subagent
conversations.

**Limitations**

- `discover --path` finds sessions started in exactly that directory, not in its subdirectories.
- `CLAUDE_CODE_PROJECT_DIR_NAME` is not supported; use `discover --all` to see such sessions.
- The latest title wins, even if an automatic title follows a custom one.

### Optional: capture through hooks

`sync` works without configuration. To capture as you work, you can register the hook command
yourself; ContextMesh never edits your hooks. In the project's `.claude/settings.local.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/context-mesh/apps/cli/dist/main.js hook claude-code",
            "async": true
          }
        ]
      }
    ]
  }
}
```

`hook codex` and `hook antigravity` accept those agents' documented payloads but have not been tried
live. They are optional too, since the MCP server catches up by itself.

The hook only continues sessions you have already imported, only accepts transcripts that
discovery finds itself, and never exits with the blocking code 2. The `Stop` hook was verified live with Claude Code 2.1.197 on Windows; other events have not been tried.
