import { useEffect, useState } from 'react';
import type { Results } from './protocol.js';
import { send, useAction } from './rpc.js';
import { AGENTS, Button, Empty, Problem, Time, agentKey, count } from './ui.js';

export function Conversation({ sessionId }: { sessionId: string }) {
  const [pages, setPages] = useState<NonNullable<Results['conversation']>[]>([]);
  const [missing, setMissing] = useState(false);
  const { busy, error, run } = useAction();

  useEffect(() => {
    run(async () => {
      const page = await send({ method: 'conversation', sessionId, offset: 0 });
      if (page) setPages([page]);
      else setMissing(true);
    });
  }, [run, sessionId]);

  const first = pages[0];
  const nextOffset = pages.at(-1)?.nextOffset ?? null;
  if (missing) {
    return (
      <Empty title="This conversation is not in the open project">
        <p>It was removed, or belongs to another folder.</p>
      </Empty>
    );
  }
  if (!first) return <Problem message={error} />;
  const agent = AGENTS[agentKey(first.session.agent)];
  return (
    <main className="mx-auto max-w-3xl px-6 py-6">
      <h1 className="text-xl font-semibold">{first.session.title}</h1>
      <p className="text-muted">
        {first.session.author !== null && `${first.session.author}, `}
        {agent.name}, {count(first.session.messages, 'message')}
        {first.session.updatedAt !== null && (
          <>
            , last active <Time at={first.session.updatedAt} />
          </>
        )}
      </p>
      <div className="pt-2 pb-6">
        {(first.canShare || first.shared) && (
          <Button
            disabled={busy}
            onClick={() => {
              run(async () => {
                await send({ method: 'shareSession', sessionId, share: !first.shared });
                const page = await send({ method: 'conversation', sessionId, offset: 0 });
                if (page) setPages([page]);
              });
            }}
          >
            {first.shared ? 'Stop sharing with team' : 'Share with team'}
          </Button>
        )}
        {first.canRemove && (
          <Button
            tone="danger"
            disabled={busy}
            onClick={() => {
              run(async () => {
                await send({ method: 'teamRemoveItem', kind: 'session', id: sessionId });
                if (!(await send({ method: 'conversation', sessionId, offset: 0 }))) {
                  setPages([]);
                  setMissing(true);
                }
              });
            }}
          >
            Remove for the whole team
          </Button>
        )}
      </div>
      <ol className="space-y-5">
        {pages
          .flatMap((page) => page.messages)
          .map((message, index) => (
            <li
              key={index}
              className={
                message.role === 'user' ? 'bg-notice px-4 py-3' : `border-l-2 pl-4 ${agent.line}`
              }
            >
              <p className="flex justify-between gap-2 text-muted">
                <span>
                  {message.role === 'user' ? (first.session.author ?? 'You') : agent.name}
                </span>
                <Time at={message.timestamp} />
              </p>
              <p className="break-words whitespace-pre-wrap">{message.text}</p>
            </li>
          ))}
      </ol>
      {nextOffset !== null && (
        <div className="pt-6">
          <Button
            disabled={busy}
            onClick={() => {
              run(async () => {
                const page = await send({ method: 'conversation', sessionId, offset: nextOffset });
                if (page) setPages((shown) => [...shown, page]);
              });
            }}
          >
            Show more messages
          </Button>
        </div>
      )}
      <Problem message={error} />
    </main>
  );
}
