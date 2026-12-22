# ContextMesh

Switch between Claude Code, Codex and Antigravity without explaining your project again. ContextMesh
gives the assistants you already use a shared, searchable memory of the conversations you choose.

## Get started

1. Open the ContextMesh view and, under **Import**, choose the conversations to share.
2. Under **Settings**, connect your assistants. Restart them; they may ask you to approve the server.
3. Ask one assistant to "create a handoff" and another to "resume the handoff". Or just ask why
   something was decided.

## Work with teammates

Under **Team**, you can share single conversations and memories, see who is working on what, and let
assistants claim tickets. This needs a Supabase project that your team controls. Without one, ContextMesh
never uses the network.

## Privacy

- Nothing is imported, shared or changed in your assistants' configuration without asking you.
- Your memory is one unencrypted database on this computer.
- **What a connected assistant reads is sent to its provider**, for example a Claude Code conversation to
  OpenAI through Codex.
- Common credentials are removed before anything is stored. This does not find every secret.

## Requirements

VS Code 1.107 or later, or Antigravity. Local folders only: SSH, WSL and containers are not supported.
