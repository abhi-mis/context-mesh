# Setting up a team server

One person does this once. Teammates only need an invitation link. ContextMesh has no server of its own:
your team's shared data is in a Supabase project that you control. Its free plan is enough to start with.
In December 2026 that meant 500 MB of data and a pause after a week without use.

**The Team tab of ContextMesh guides you through these steps**: it opens each page, copies what you need
there, and checks whether the database script and GitHub sign-in are in place. This page is for reference.

> Checked with a hosted Supabase project so far: reaching it, its key, the database script and that GitHub
> sign-in is on. Signing in and sharing have only been tested against an imitation. Please report problems.

## 1. Create the project

1. Create a project at [supabase.com](https://supabase.com), for ContextMesh only.
2. Open **SQL Editor**, paste the whole of
   [the migration](../supabase/migrations/20261222000000_team_collaboration.sql) and run it once.

## 2. Allow signing in with GitHub

1. On GitHub, under **Settings > Developer settings > OAuth Apps**, register a new application. Its
   callback URL is `https://YOUR-PROJECT.supabase.co/auth/v1/callback`. Leave device flow off.
2. In Supabase, under **Authentication > Providers > GitHub**, enable GitHub and enter the client ID and
   a new client secret.
3. Under **Authentication > URL Configuration**, add these redirect URLs exactly as written:

   ```text
   vscode://contextmesh.contextmesh/auth
   antigravity-ide://contextmesh.contextmesh/auth
   ```

Anyone with a GitHub account can then sign in, and create a workspace of their own on your server, but
sees nothing of yours without an invitation. To prevent this, turn off new sign-ups once your team has
joined.

## 3. Connect ContextMesh

1. In Supabase, copy the project URL (the address of its dashboard works too) and the **publishable** key (`sb_publishable_…`). Never use a secret
   or `service_role` key: it bypasses all rules. ContextMesh refuses them.
2. In the ContextMesh view, open **Team**, enter both, and sign in.
3. Create a workspace, connect the open project, and choose **Copy invitation link**.

Send the link privately. It works for 10 people and 7 days, and can be revoked. Teammates open it, or
paste it under **Team > Join with an invitation**.

## What is shared, and when

| What                             | Shared when                                                      |
| -------------------------------- | ---------------------------------------------------------------- |
| Project name, Git address        | You connect a project that is new to the workspace               |
| Your GitHub login                | You create or join a workspace                                   |
| A conversation, and what follows | You choose **Share with team** in it. Never tool calls or output |
| A memory or handoff              | You change who it is visible to                                  |
| Assistants, branch, file names   | You turn on **Show the team what I am working on**               |
| Task claims                      | You, or an assistant on your behalf, claim a task                |

**Whoever administers the Supabase project can read everything on it.** Teammates' assistants can read
what is shared with them, which sends it to their providers.
