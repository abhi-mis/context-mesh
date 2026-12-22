import { useState } from 'react';
import type { AvailableSession, ImportOutcome } from './protocol.js';
import { send, useAction, useData } from './rpc.js';
import { AGENTS, Button, Empty, Problem, Time, agentKey, count } from './ui.js';

export function Import() {
  const { data, error } = useData('available');
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [located, setLocated] = useState<readonly string[] | null>(null);
  const action = useAction();
  if (error !== null) return <Problem message={error} />;
  if (!data) return <p className="px-3 text-muted">Looking for conversations…</p>;

  const known = data.filter((s) => s.workspaceKnown);
  const unknown = data.filter((s) => !s.workspaceKnown);
  const matches = unknown.filter((s) => located?.includes(s.nativeSessionId));
  const importAll = (sessions: readonly AvailableSession[]): void => {
    action.run(async () => {
      const result = await send({
        method: 'import',
        sessions: sessions.map(({ agentId, nativeSessionId }) => ({ agentId, nativeSessionId })),
      });
      if (result) setOutcome(result);
    });
  };

  return (
    <div className="space-y-4 pb-4">
      <p className="px-3 text-muted">
        Listed by date and size only. A conversation is read when you import it.
      </p>
      {action.busy && (
        <p role="status" className="px-3">
          Working…
        </p>
      )}
      <Problem message={action.error} />
      {outcome && (
        <div role="status" className="mx-3 bg-notice px-3 py-2">
          Imported {count(outcome.imported, 'conversation')} with{' '}
          {count(outcome.messages, 'entry', 'entries')}.
          {outcome.redactions > 0 &&
            ` Removed ${count(outcome.redactions, 'possible credential')}.`}
          {outcome.errors.map((message, index) => (
            <Problem key={index} message={message} />
          ))}
        </div>
      )}
      {known.length === 0 && unknown.length === 0 && (
        <Empty title="No new conversations">
          <p>Conversations you have in this folder with an installed assistant appear here.</p>
        </Empty>
      )}
      {known.length > 0 && (
        <SessionList
          title="In this project"
          sessions={known}
          busy={action.busy}
          onImport={importAll}
        />
      )}
      {unknown.length > 0 && located === null && (
        <section className="space-y-2 px-3">
          <h2 className="font-semibold">From Antigravity</h2>
          <p className="text-muted">
            Antigravity does not record which project a conversation belongs to.{' '}
            {count(unknown.length, 'conversation')} could be from here. ContextMesh can check which
            of them used files in this folder. Nothing is stored.
          </p>
          <Button
            disabled={action.busy}
            onClick={() => {
              action.run(async () => {
                setLocated(await send({ method: 'locate' }));
              });
            }}
          >
            Check conversations
          </Button>
        </section>
      )}
      {located !== null &&
        (matches.length > 0 ? (
          <SessionList
            title="From Antigravity, used files here"
            sessions={matches}
            busy={action.busy}
            onImport={importAll}
          />
        ) : (
          <p className="px-3 text-muted">
            No other Antigravity conversation used files in this folder.
          </p>
        ))}
    </div>
  );
}

function SessionList({
  title,
  sessions,
  busy,
  onImport,
}: {
  title: string;
  sessions: readonly AvailableSession[];
  busy: boolean;
  onImport: (sessions: readonly AvailableSession[]) => void;
}) {
  return (
    <section>
      <div className="flex items-center justify-between gap-2 px-3 pb-1">
        <h2 className="font-semibold">{title}</h2>
        <Button
          tone="main"
          disabled={busy}
          onClick={() => {
            onImport(sessions);
          }}
        >
          Import all {sessions.length}
        </Button>
      </div>
      <ul>
        {sessions.map((session) => {
          const agent = AGENTS[agentKey(session.agentId)];
          return (
            <li
              key={session.nativeSessionId}
              className="flex items-center gap-2 px-3 py-1 hover:bg-hover"
            >
              <span aria-hidden className={`size-2 shrink-0 rounded-full ${agent.fill}`} />
              <span className="min-w-0 flex-1 truncate" title={session.nativeSessionId}>
                {agent.name}, <Time at={session.modifiedAt} />
              </span>
              <span className="text-muted">{size(session.sizeBytes)}</span>
              <Button
                tone="plain"
                disabled={busy}
                onClick={() => {
                  onImport([session]);
                }}
              >
                Import
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function size(bytes: number): string {
  return bytes < 1_000_000
    ? `${Math.max(1, Math.round(bytes / 1000))} KB`
    : `${(bytes / 1_000_000).toFixed(1)} MB`;
}
