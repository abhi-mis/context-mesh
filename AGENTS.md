# Guidance for coding agents

ContextMesh is a TypeScript monorepo (pnpm, strict ESM). Read `docs/ARCHITECTURE.md` before
structural changes and `docs/IMPLEMENTATION_STATUS.md` for what really exists.

## Commands

- `pnpm check`: everything CI runs. Run it before declaring work complete.
- `pnpm check:unit`: tests against source, no build needed.
- `pnpm build && pnpm check:e2e`: tests that spawn the built CLI.
- `pnpm test:ide`: runs the extension in the installed IDEs with temporary profiles. Run it after changing
  `apps/extension` or the webview protocol.

## Rules

- Never read real transcripts under `~/.claude` (or `~/.codex`, `~/.gemini`) without the user's
  explicit permission. Tests use synthetic data from `tests/support`.
- Never log or put conversation content in errors. Report counts and positions.
- Network code belongs in `packages/collaboration` only, and only the extension may use it. ESLint
  enforces this. The MCP server and CLI stay offline.
- Nothing is uploaded unless its owner shared that item. Everything sent passes the `Redactor` again.
- Changes in `supabase/migrations` need tests in `packages/collaboration/test/rules.test.ts` that try to
  get around them. Once a team uses a migration, append a new one instead of editing it.
- All text must pass through the `Redactor` before `ContextStore`. Redact before truncating.
- MCP tools must not accept a project or path; a server serves one project.
- In the MCP server, stdout carries the protocol. Log to stderr, without content.
- Never edit a released migration in `packages/storage/src/migrations.ts`; append one.
- Event ids are deterministic. Changing their inputs duplicates existing users' events.
- Do not claim a capability is `supported` in an adapter until it has been verified; record the
  evidence in `docs/FEASIBILITY.md`.
- Do not modify users' agent configuration, except the `contextmesh` entry after the user confirms.
- In the extension, imports, deletions and configuration changes are confirmed by the host, never by
  the webview. Every webview request is validated with the schemas in `protocol.ts`.
- Compare paths only after `canonicalPath`.
- Keep `docs/IMPLEMENTATION_STATUS.md` accurate.
