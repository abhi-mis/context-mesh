# Product

ContextMesh is an IDE-native, agent-agnostic memory and collaboration layer for AI-assisted
development. It is not another assistant, IDE, chatbot or desktop application.

## Pillars

1. **Cross-agent memory.** A developer who moves from Antigravity to Claude Code or Codex should
   not have to explain the project again. ContextMesh captures conversations, distils project
   knowledge, and serves the _relevant_ parts to other assistants over MCP.
2. **Team collaboration.** Teammates using different assistants can, with explicit consent, share
   sessions, decisions and tasks, and their assistants can discover, for example, that someone is
   already working on EL-343.

## Requirements

- Runs inside VS Code and compatible IDEs; no separate desktop app or mandatory daemon.
- Local-first. Cloud synchronization is optional and used only for collaboration.
- Conversations and memories are private by default; sharing requires explicit consent.
- No mandatory paid LLM API, and no infrastructure cost for the MVP.
- Existing assistant workflows and configuration are preserved.
- Windows, macOS and Linux; multiple workspaces, projects and repositories.

Success means a second assistant can answer "why was it done this way?" from history it did not
witness, with a reference to the original conversation.
