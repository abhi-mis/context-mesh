# Releasing the extension

Nothing has been published yet. These steps need accounts and decisions of the project owner.

## Before the first release

1. **Name and publisher.** Check that the name is free to use. The publisher and name form the extension
   id, `contextmesh.contextmesh`. It is part of the sign-in address and invitation links, so if it
   changes, also change `packages/collaboration/src/invitation.ts` and
   [TEAM_SETUP.md](TEAM_SETUP.md). Changing it after a release breaks both for existing users.
2. **CI.** It must pass on Windows, macOS and Linux. It runs with every push to `main`.
3. **Team server.** Go through the setup in the Team tab, and [TEAM_SETUP.md](TEAM_SETUP.md) once with a hosted project.

## Every release

1. Raise `version` in `apps/extension/package.json` and describe the changes in its `CHANGELOG.md`.
2. Run `pnpm check` and `pnpm test:ide`. Local and Supabase migrations that users already have must be
   unchanged.
3. Run `pnpm package:extension`, install the file by hand in VS Code and Antigravity, and try it.
4. Publish the same file to both registries. Antigravity and other editors do not use Microsoft's:

   ```sh
   npx vsce publish --packagePath apps/extension/dist/contextmesh.vsix
   npx ovsx publish apps/extension/dist/contextmesh.vsix
   ```

Tell users to update in all their IDEs. They share one database, and an older version refuses to open it
after a newer one has upgraded it.
