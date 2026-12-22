import { useState, type ReactNode } from 'react';
import type { Request, TeamStatus, TeamWorkspace } from './protocol.js';
import { send, useAction, useData } from './rpc.js';
import { AGENTS, Button, Problem, Time, agentKey, count, fieldClass } from './ui.js';

type Run = ReturnType<typeof useAction>['run'];
type Link = NonNullable<TeamStatus['link']>;

export function Team() {
  const { data: status, error } = useData('team');
  const action = useAction();
  const { busy, run } = action;
  if (error !== null) return <Problem message={error} />;
  if (!status) return null;
  const { server, setup, user, workspaces, link, problem } = status;
  const linked = workspaces.find((w) => w.id === link?.workspaceId);
  return (
    <>
      <Problem message={action.error ?? problem} />
      <div className="space-y-6 px-3 pb-6">
        {server === null && (
          <Section title="Join your team">
            <p className="text-muted">
              Did a teammate send you an invitation link? Paste it here. You need nothing else.
            </p>
            <JoinField busy={busy} run={run} />
          </Section>
        )}
        {link && <Project link={link} userName={user?.name ?? null} busy={busy} run={run} />}
        {server === null ? (
          <Setup busy={busy} run={run} />
        ) : user === null && setup?.problem ? (
          <WrongServer server={server} problem={setup.problem} busy={busy} run={run} />
        ) : user === null && setup && !setup.ready ? (
          <SetupSteps setup={setup} server={server} busy={busy} run={run} />
        ) : user === null ? (
          <Section title="Sign in">
            <p className="text-muted">
              Your team&apos;s data is on {new URL(server).host}. Signing in opens GitHub in your
              browser. This server then receives your GitHub name and email address, but no access
              to your repositories.
            </p>
            <Button
              tone="main"
              disabled={busy}
              onClick={() => {
                run(() => send({ method: 'teamSignIn' }));
              }}
            >
              Sign in with GitHub
            </Button>
            <details>
              <summary className="cursor-pointer text-muted">
                Did you set up this server, or does the browser not come back here?
              </summary>
              <div className="space-y-2 pt-2">
                <Redirects busy={busy} run={run} />
              </div>
            </details>
            <ChangeServer busy={busy} run={run} />
          </Section>
        ) : (
          <>
            {linked && <Workspace workspace={linked} userId={user.id} link={link} run={run} />}
            {!link && (
              <>
                {workspaces.map((workspace) => (
                  <Connect key={workspace.id} workspace={workspace} busy={busy} run={run} />
                ))}
                <Section title="Create a workspace">
                  <p className="text-muted">
                    A workspace holds the people and projects of one team. Nothing is shared until
                    you choose it.
                  </p>
                  <SubmitField
                    label="Name"
                    button="Create workspace"
                    maxLength={100}
                    busy={busy}
                    onSubmit={(name) => {
                      run(() => send({ method: 'teamCreateWorkspace', name }));
                    }}
                  />
                </Section>
              </>
            )}
            <Section title="Account">
              <p className="text-muted">
                Signed in as {user.name} on {new URL(server).host}. What you shared stays there
                after signing out.
              </p>
              <Button
                tone="plain"
                disabled={busy}
                onClick={() => {
                  run(() => send({ method: 'teamSignOut' }));
                }}
              >
                Sign out
              </Button>{' '}
              <ChangeServer busy={busy} run={run} />
            </Section>
          </>
        )}
        {!link && server !== null && (
          <Section title="Join with an invitation">
            <JoinField busy={busy} run={run} />
          </Section>
        )}
      </div>
    </>
  );
}

function JoinField({ busy, run }: { busy: boolean; run: Run }) {
  return (
    <SubmitField
      label="Invitation link"
      button="Join"
      maxLength={5000}
      busy={busy}
      onSubmit={(text) => {
        run(() => send({ method: 'teamJoin', link: text }));
      }}
    />
  );
}

function Setup({ busy, run }: { busy: boolean; run: Run }) {
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  return (
    <Section title="Start a team">
      <p className="text-muted">
        Share chosen conversations and knowledge with teammates, and see who works on what. The data
        is kept in a free Supabase project that you own. One person sets it up once, in about ten
        minutes. Everyone else only needs an invitation.
      </p>
      <p>
        First create a project, or open one that you use for ContextMesh only. Copy its project URL,
        and its publishable key from the project settings under API Keys.
      </p>
      <StepButton step="project" busy={busy} run={run}>
        Open Supabase
      </StepButton>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          run(() => send({ method: 'teamSetServer', url, key }));
        }}
      >
        <label className="block">
          Project URL
          <input
            className={fieldClass}
            required
            placeholder="https://your-project.supabase.co"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
            }}
          />
        </label>
        <label className="block">
          Publishable key
          <input
            className={fieldClass}
            required
            placeholder="sb_publishable_…"
            value={key}
            onChange={(event) => {
              setKey(event.target.value);
            }}
          />
        </label>
        <Button tone="main" type="submit" disabled={busy}>
          Continue
        </Button>
      </form>
    </Section>
  );
}

type Step = Extract<Request, { method: 'teamSetupStep' }>['step'];
type ServerSetup = NonNullable<TeamStatus['setup']>;

function StepButton({
  step,
  busy,
  run,
  children,
}: {
  step: Step;
  busy: boolean;
  run: Run;
  children: ReactNode;
}) {
  return (
    <Button
      disabled={busy}
      onClick={() => {
        run(() => send({ method: 'teamSetupStep', step }));
      }}
    >
      {children}
    </Button>
  );
}

function ChangeServer({ busy, run }: { busy: boolean; run: Run }) {
  return (
    <Button
      tone="plain"
      disabled={busy}
      onClick={() => {
        run(() => send({ method: 'teamForgetServer' }));
      }}
    >
      Use another server
    </Button>
  );
}

function CheckAgain({ busy, run }: { busy: boolean; run: Run }) {
  return (
    <Button
      tone="main"
      disabled={busy}
      onClick={() => {
        run(() => send({ method: 'teamCheckServer' }));
      }}
    >
      Check again
    </Button>
  );
}

const SERVER_PROBLEMS = {
  unreachable:
    'could not be reached. Check your connection. Free projects pause after a week without use, and can be resumed in Supabase.',
  'not-supabase':
    'is not a Supabase project. Its address looks like https://your-project.supabase.co.',
  'wrong-key': 'does not accept the saved key. Enter the publishable key of the same project.',
} as const;

function WrongServer({
  server,
  problem,
  busy,
  run,
}: {
  server: string;
  problem: keyof typeof SERVER_PROBLEMS;
  busy: boolean;
  run: Run;
}) {
  return (
    <Section title="Team server">
      <p>
        {new URL(server).host} {SERVER_PROBLEMS[problem]}
      </p>
      <div className="flex gap-3">
        <CheckAgain busy={busy} run={run} />
        <ChangeServer busy={busy} run={run} />
      </div>
    </Section>
  );
}

/** The steps for the one person who sets the server up. What is done is checked, not assumed. */
function SetupSteps({
  setup,
  server,
  busy,
  run,
}: {
  setup: ServerSetup;
  server: string;
  busy: boolean;
  run: Run;
}) {
  return (
    <Section title={`Set up ${new URL(server).host}`}>
      <p className="text-muted">
        You do this once. If someone else set up the server, ask them to finish it.
      </p>
      <ol className="space-y-4">
        <SetupStep title="1. Connect the project" done />
        <SetupStep title="2. Create the tables" done={setup.database}>
          <p>
            This copies a script and opens the SQL editor. Paste the script there and run it, once.
          </p>
          <StepButton step="database" busy={busy} run={run}>
            {setup.hosted ? 'Copy script and open editor' : 'Copy script and open Supabase'}
          </StepButton>
        </SetupStep>
        <SetupStep title="3. Allow signing in with GitHub" done={setup.github}>
          <p>
            Register an application on GitHub. Any name and homepage will do. The callback URL is
            copied for you. Then create a client secret.
          </p>
          <StepButton step="github-app" busy={busy} run={run}>
            Copy callback URL and open GitHub
          </StepButton>
          <p>
            In Supabase, turn on GitHub and enter the client ID and secret there. Never enter the
            secret here.
          </p>
          <StepButton step="provider" busy={busy} run={run}>
            Open sign-in providers
          </StepButton>
        </SetupStep>
        <SetupStep title="4. Let the browser return to your IDE" done={null}>
          <Redirects busy={busy} run={run} />
        </SetupStep>
      </ol>
      <div className="flex gap-3">
        <CheckAgain busy={busy} run={run} />
        <ChangeServer busy={busy} run={run} />
      </div>
    </Section>
  );
}

/** `done` is null for what cannot be checked from here. */
function SetupStep(props: { title: string; done: boolean | null; children?: ReactNode }) {
  return (
    <li className="space-y-2">
      <h3 className="font-semibold">
        {props.title}
        {props.done === true && <span className="font-normal text-muted"> (done)</span>}
      </h3>
      {props.done !== true && props.children}
    </li>
  );
}

function Redirects({ busy, run }: { busy: boolean; run: Run }) {
  return (
    <>
      <p>
        In Supabase, add both addresses under Redirect URLs. Without them, signing in ends on a page
        that cannot be opened. ContextMesh cannot check this step.
      </p>
      <div className="flex flex-wrap gap-2">
        <StepButton step="redirects" busy={busy} run={run}>
          Open URL settings
        </StepButton>
        <StepButton step="copy-redirect-vscode" busy={busy} run={run}>
          Copy for VS Code
        </StepButton>
        <StepButton step="copy-redirect-antigravity" busy={busy} run={run}>
          Copy for Antigravity
        </StepButton>
      </div>
    </>
  );
}

function Connect({ workspace, busy, run }: { workspace: TeamWorkspace; busy: boolean; run: Run }) {
  const match = workspace.projects.find((project) => project.matches);
  const [choice, setChoice] = useState(match?.id ?? 'new');
  const canCreate = workspace.role !== 'viewer';
  return (
    <Section title={workspace.name}>
      <p className="text-muted">
        {count(workspace.members.length, 'member')}. Connect this folder to one of its projects to
        work together.
      </p>
      <label className="block">
        Project
        <select
          className={fieldClass}
          value={choice}
          onChange={(event) => {
            setChoice(event.target.value);
          }}
        >
          {workspace.projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
              {project.matches && ' (same repository)'}
            </option>
          ))}
          {canCreate && !match && <option value="new">New project for this folder</option>}
        </select>
      </label>
      <Button
        tone="main"
        disabled={busy || (choice === 'new' && !canCreate)}
        onClick={() => {
          run(() =>
            send({
              method: 'teamLink',
              workspaceId: workspace.id,
              projectId: choice === 'new' ? null : choice,
            }),
          );
        }}
      >
        Connect project
      </Button>
    </Section>
  );
}

function Project({
  link,
  userName,
  busy,
  run,
}: {
  link: Link;
  userName: string | null;
  busy: boolean;
  run: Run;
}) {
  const [task, setTask] = useState('');
  const others = link.activity.filter((person) => !person.isUser);
  const act = (action: 'claim' | 'release' | 'done', key: string, title = ''): void => {
    run(async () => {
      await send({ method: 'teamTask', action, key, title });
      if (action === 'claim') setTask('');
    });
  };
  return (
    <>
      <Section title="Who is working on what">
        {others.length === 0 ? (
          <p className="text-muted">No teammate shares their activity yet.</p>
        ) : (
          <ul className="space-y-2">
            {others.map((person) => (
              <li key={person.name}>
                <span className="flex items-center gap-1.5">
                  {person.name}
                  {person.agents.map((agent) => (
                    <span
                      key={agent}
                      title={AGENTS[agentKey(agent)].name}
                      className={`size-2 rounded-full ${AGENTS[agentKey(agent)].fill}`}
                    />
                  ))}
                </span>
                <span className="block break-words text-muted">
                  {person.active ? 'Active now' : <Time at={person.seenAt} />}
                  {person.gitBranch !== null && `, on ${person.gitBranch}`}
                  {person.changedFiles.length > 0 &&
                    `, ${count(person.changedFiles.length, 'changed file')}`}
                </span>
              </li>
            ))}
          </ul>
        )}
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5 accent-action"
            disabled={busy}
            checked={link.shareActivity}
            onChange={(event) => {
              const share = event.target.checked;
              run(() => send({ method: 'teamShareActivity', share }));
            }}
          />
          Show the team what I am working on
        </label>
      </Section>

      <Section title="Tasks">
        {link.tasks.length > 0 && (
          <ul className="space-y-2">
            {link.tasks.map((item) => (
              <li key={item.key} className="grid grid-cols-[1fr_auto] gap-x-2">
                <span className="min-w-0 break-words">
                  {item.title}
                  {item.title.toLowerCase() !== item.key && ` (${item.key.toUpperCase()})`}
                </span>
                {(item.heldByUser || link.role === 'owner') && (
                  <span className="flex gap-3">
                    <Button
                      tone="plain"
                      disabled={busy}
                      onClick={() => {
                        act('done', item.key);
                      }}
                    >
                      Done
                    </Button>
                    <Button
                      tone="plain"
                      disabled={busy}
                      onClick={() => {
                        act('release', item.key);
                      }}
                    >
                      Release
                    </Button>
                  </span>
                )}
                <span className="col-span-2 text-muted">
                  {item.heldByUser ? (userName ?? 'You') : (item.holder ?? 'Nobody')}
                  {item.claimedAt !== null && (
                    <>
                      , since <Time at={item.claimedAt} />
                    </>
                  )}
                  {item.gitBranch !== null && `, on ${item.gitBranch}`}
                </span>
              </li>
            ))}
          </ul>
        )}
        {link.role !== 'viewer' && (
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              // "EL-343 Fix the export" is a key with a title.
              const [first = '', ...rest] = task.trim().split(/\s+/);
              const isKey = /\d/.test(first);
              act('claim', isKey ? first : task.trim(), isKey ? rest.join(' ') : '');
            }}
          >
            <input
              aria-label="Task you are starting"
              placeholder="EL-343 Fix the export"
              className={fieldClass}
              required
              maxLength={100}
              value={task}
              onChange={(event) => {
                setTask(event.target.value);
              }}
            />
            <Button type="submit" disabled={busy}>
              Claim
            </Button>
          </form>
        )}
      </Section>

      <Section title="Connection">
        <p className="text-muted">
          Connected to {link.projectName} in {link.workspaceName}.{' '}
          {link.syncedAt === null ? (
            'Not updated yet.'
          ) : (
            <>
              Updated <Time at={link.syncedAt} />.
            </>
          )}
          {link.role === 'viewer'
            ? ' You can read what is shared, but not share.'
            : ' To share a conversation, open it from the timeline.'}
        </p>
        <Button
          tone="danger"
          disabled={busy}
          onClick={() => {
            run(() => send({ method: 'teamUnlink' }));
          }}
        >
          Disconnect this project
        </Button>
      </Section>
    </>
  );
}

const ROLES = { owner: 'Owner', member: 'Member', viewer: 'Can only read' } as const;

function Workspace({
  workspace,
  userId,
  link,
  run,
}: {
  workspace: TeamWorkspace;
  userId: string;
  link: Link | null;
  run: Run;
}) {
  const [role, setRole] = useState<'member' | 'viewer'>('member');
  const [copied, setCopied] = useState(false);
  const owner = workspace.role === 'owner';
  const project = workspace.projects.find((p) => p.id === link?.projectId);
  const access = project?.access ?? null;
  const setAccess = (userIds: readonly string[] | null): void => {
    if (project) run(() => send({ method: 'teamSetAccess', projectId: project.id, userIds }));
  };
  return (
    <>
      <Section title={`People in ${workspace.name}`}>
        <ul className="space-y-2">
          {workspace.members.map((member) => (
            <li key={member.userId} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                {member.name}
                {member.userId === userId && ' (you)'}
              </span>
              {owner && member.userId !== userId ? (
                <span className="flex shrink-0 items-center gap-3">
                  <select
                    aria-label={`Role of ${member.name}`}
                    className={fieldClass}
                    value={member.role}
                    onChange={(event) => {
                      const { value } = event.target;
                      if (value !== 'owner' && value !== 'member' && value !== 'viewer') return;
                      run(() =>
                        send({
                          method: 'teamSetRole',
                          workspaceId: workspace.id,
                          userId: member.userId,
                          role: value,
                        }),
                      );
                    }}
                  >
                    {Object.entries(ROLES).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <Button
                    tone="plain"
                    onClick={() => {
                      run(() =>
                        send({
                          method: 'teamRemoveMember',
                          workspaceId: workspace.id,
                          userId: member.userId,
                        }),
                      );
                    }}
                  >
                    Remove
                  </Button>
                </span>
              ) : (
                <span className="text-muted">{ROLES[member.role]}</span>
              )}
            </li>
          ))}
        </ul>
        {owner && (
          <>
            <div className="flex gap-2">
              <select
                aria-label="Role of invited people"
                className={fieldClass}
                value={role}
                onChange={(event) => {
                  setRole(event.target.value === 'viewer' ? 'viewer' : 'member');
                }}
              >
                <option value="member">Can share and claim tasks</option>
                <option value="viewer">Can only read</option>
              </select>
              <span className="shrink-0">
                <Button
                  tone="main"
                  onClick={() => {
                    run(async () => {
                      const { id: workspaceId } = workspace;
                      setCopied(await send({ method: 'teamInvite', workspaceId, role }));
                    });
                  }}
                >
                  Copy invitation link
                </Button>
              </span>
            </div>
            {copied && <p role="status">Copied. Send the link to your teammates privately.</p>}
            {workspace.invitations.length > 0 && (
              <ul className="space-y-1 text-muted">
                {workspace.invitations.map((invitation) => (
                  <li key={invitation.id} className="flex justify-between gap-2">
                    <span>
                      Link for {count(invitation.usesLeft, 'person', 'people')}, ends{' '}
                      <Time at={invitation.expiresAt} />
                    </span>
                    <Button
                      tone="plain"
                      onClick={() => {
                        run(() => send({ method: 'teamRevoke', invitationId: invitation.id }));
                      }}
                    >
                      Revoke
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Section>

      {owner && project && (
        <Section title={`Who can see ${project.name}`}>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 accent-action"
              checked={access === null}
              onChange={(event) => {
                setAccess(event.target.checked ? null : []);
              }}
            />
            Everyone in the workspace
          </label>
          {access !== null &&
            workspace.members.map((member) => (
              <label key={member.userId} className="flex items-start gap-2 pl-5">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-action"
                  disabled={member.role === 'owner'}
                  checked={member.role === 'owner' || access.includes(member.userId)}
                  onChange={(event) => {
                    const rest = access.filter((id) => id !== member.userId);
                    setAccess(event.target.checked ? [...rest, member.userId] : rest);
                  }}
                />
                {member.name}
                {member.role === 'owner' && ' (owners always can)'}
              </label>
            ))}
        </Section>
      )}

      <div className="flex gap-4">
        <Button
          tone="danger"
          onClick={() => {
            run(() => send({ method: 'teamLeave', workspaceId: workspace.id }));
          }}
        >
          Leave workspace
        </Button>
        {owner && (
          <Button
            tone="danger"
            onClick={() => {
              run(() => send({ method: 'teamDeleteWorkspace', workspaceId: workspace.id }));
            }}
          >
            Delete workspace
          </Button>
        )}
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function SubmitField(props: {
  label: string;
  button: string;
  maxLength: number;
  busy: boolean;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState('');
  return (
    <form
      className="flex gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit(value);
      }}
    >
      <input
        aria-label={props.label}
        placeholder={props.label}
        className={fieldClass}
        required
        maxLength={props.maxLength}
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
        }}
      />
      <span className="shrink-0">
        <Button type="submit" disabled={props.busy || value.trim() === ''}>
          {props.button}
        </Button>
      </span>
    </form>
  );
}
