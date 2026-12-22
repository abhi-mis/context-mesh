# ContextMesh

Shared memory for AI coding assistants. ContextMesh captures the conversations you authorize,
normalizes them, and makes them searchable per project, so that context is not lost when you
switch between assistants.

> **Status: Phase 5, not released yet.** Import and search conversations from **Claude Code, Codex and Antigravity**, and
> share them, saved knowledge and handoffs between assistants and, if you choose, with teammates. Team
> features have not been used with a hosted Supabase project yet. See
> [implementation status](docs/IMPLEMENTATION_STATUS.md).

## Setup

Requires Node.js 22.16 or later, pnpm 10 and Git.

```sh
pnpm install
pnpm build
pnpm cli --help
```

## IDE extension

```sh
pnpm package:extension    # writes apps/extension/dist/contextmesh.vsix
```

In VS Code or Antigravity, run **Extensions: Install from VSIX...** and choose that file. Then open the
ContextMesh view in the activity bar:

1. **Import**: choose the conversations to share. They are copied only after you confirm.
2. **Settings**: connect your assistants. This adds one entry to a file in your project and shows you
   which file first. Restart the assistant afterwards; it may ask you to approve the server.
3. **Timeline** and **Memories**: browse, search and delete what is stored.

The extension brings its own runtime, so users do not need Node.js.

## Teams

Teammates can share chosen conversations and knowledge, see who works on what, and let their assistants
claim tasks. Everything is private until you share it, item by item. The data is in a Supabase project
that your team controls: see [setting up a team server](docs/TEAM_SETUP.md).

## Command line

```sh
pnpm cli agents                              # detect installed assistants
pnpm cli discover --path /path/to/project    # list its sessions (metadata only)
pnpm cli import SESSION_ID --path /path/to/project
pnpm cli search "EL-343" --path /path/to/project
pnpm cli sync                                # ingest what was appended since
pnpm cli sync --watch                        # keep doing so until Ctrl+C
pnpm cli stats
pnpm cli delete-session SESSION_ID
pnpm cli prune --older-than-days 90 --dry-run
```

`--path` is the project directory in which the assistant was used. Add `--json` for machine-readable
output (call `node apps/cli/dist/main.js` directly when piping, as pnpm prints a banner).

Separate checkouts with the same Git remote share a project automatically. To group others, use
`pnpm cli map DIR NAME`, then `pnpm cli sync`.

## Connect your assistants by hand

The extension does this for you, and the command line never edits assistant settings. Each server serves the one
project given by `--path`. Replace both paths, and configure it **per project**.

**Claude Code** (stored for you, for the current project only):

```sh
claude mcp add contextmesh -- node /path/to/context-mesh/apps/mcp-server/dist/main.js --path /path/to/project
```

**Codex**, in `.codex/config.toml` of a trusted project:

```toml
[mcp_servers.contextmesh]
command = "node"
args = ["/path/to/context-mesh/apps/mcp-server/dist/main.js", "--path", "/path/to/project"]
```

**Antigravity**, in `.agents/mcp_config.json` of the workspace:

```json
{
  "mcpServers": {
    "contextmesh": {
      "command": "node",
      "args": ["/path/to/context-mesh/apps/mcp-server/dist/main.js", "--path", "/path/to/project"]
    }
  }
}
```

Then ask, for example, "create a handoff" in one assistant and "resume the handoff" in another. Only
sessions you imported are visible; new messages in them are picked up automatically.

## Privacy

- Without a team server, ContextMesh uploads nothing. With one, it uploads only what you share, after
  asking. The command line and MCP server never use the network.
- **What an assistant retrieves over MCP is sent to that assistant's model provider**, like any other
  file it reads. Importing a Claude Code session can therefore expose it to OpenAI through Codex.
- Only sessions you import by id are read. `sync` and hooks only continue those.
- Common credential formats are redacted before storage. This is best effort, **not** a guarantee.
- Tool output is not stored unless you pass `--include-tool-output`.
- The database is unencrypted, in your user data directory (`CONTEXTMESH_HOME` overrides it).

See [SECURITY.md](docs/SECURITY.md) for details.

## Development

`pnpm check` builds, then runs type checking, linting, formatting, unit and e2e tests in parallel.

`pnpm test:ide` runs the extension inside your installed VS Code and Antigravity, with temporary
profiles and made-up data. It opens windows briefly and is not part of CI.

Documentation: [product](docs/PRODUCT.md) · [architecture](docs/ARCHITECTURE.md) ·
[feasibility](docs/FEASIBILITY.md) · [agent integrations](docs/AGENT_INTEGRATIONS.md) ·
[roadmap](docs/ROADMAP.md) ·
[releasing](docs/RELEASING.md)

## License

Copyright 2026 Abhishek Mishra. Licensed under the [Apache License 2.0](LICENSE).
