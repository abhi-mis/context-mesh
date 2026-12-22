# Roadmap

1. **Core foundation and Claude Code** (done): contracts, adapter interface,
   import, incremental ingestion, project identity, SQLite and FTS5, redaction, CLI.
2. **Cross-agent memory** (done): Codex, Antigravity, MCP server, context
   retrieval, handoffs, live continuity between Claude Code and Codex.
3. **IDE extension** (done): VS Code extension and webviews, memory and
   session explorers, agent configuration, privacy controls, Antigravity compatibility.
4. **Team collaboration** (done; not yet tried with a hosted server): Supabase schema and login,
   workspaces, invitations, permissions, shared memory and conversations, activity, tasks.
5. **Production readiness** (implemented, awaiting review; nothing published): security review and
   hardening, offline synchronization, performance, packaging, release guide.

## Before the first release

These need accounts or decisions of the project owner. [RELEASING.md](RELEASING.md) has the steps.

1. Follow [TEAM_SETUP.md](TEAM_SETUP.md) with a hosted Supabase project, and fix what differs.
2. Get CI to pass on macOS and Linux.
3. Choose a name and publisher.
4. Install the packaged extension in both IDEs and use it for real work.

## Ideas for later

- Supabase Realtime instead of asking every 15 seconds.
- End-to-end encryption of shared content.
- Automated tests of the React components.
