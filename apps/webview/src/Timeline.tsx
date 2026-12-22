import type { TimelineEntry } from './protocol.js';
import { send, useAction, useData } from './rpc.js';
import { AGENTS, Button, Empty, Problem, Time, agentKey, count, type AgentKey } from './ui.js';

const LANES: AgentKey[] = ['claude-code', 'codex', 'antigravity', 'other'];
const LANE_X = ['left-2', 'left-5', 'left-8', 'left-11'];
const GUTTER = ['w-6', 'w-9', 'w-12', 'w-15'];

const laneOf = (entry: TimelineEntry): AgentKey =>
  agentKey(entry.kind === 'session' ? entry.session.agent : entry.handoff.createdBy);

/**
 * One strand per assistant, like a Git graph. A session sits on the strand of its assistant; a
 * handoff ties all strands together, because any of them can pick it up.
 */
export function Timeline({ onImport }: { onImport: () => void }) {
  const { data, error } = useData('timeline');
  if (error !== null) return <Problem message={error} />;
  if (!data) return null;
  if (data.length === 0) {
    return (
      <Empty title="No conversations yet">
        <p>
          Import conversations you had about this project. Your other assistants can then look
          things up in them.
        </p>
        <Button tone="main" onClick={onImport}>
          Choose conversations
        </Button>
      </Empty>
    );
  }
  const lanes = LANES.filter((lane) => data.some((entry) => laneOf(entry) === lane));
  return (
    <>
      <ul aria-label="Assistants" className="flex flex-wrap gap-x-3 gap-y-1 px-3 pb-2 text-muted">
        {lanes.map((lane) => (
          <li key={lane} className="flex items-center gap-1.5">
            <span className={`size-2 rounded-full ${AGENTS[lane].fill}`} />
            {AGENTS[lane].name}
          </li>
        ))}
      </ul>
      <ol>
        {data.map((entry) => (
          <Row
            key={entry.kind === 'session' ? entry.session.sessionId : entry.handoff.id}
            entry={entry}
            lanes={lanes}
          />
        ))}
      </ol>
    </>
  );
}

function Row({ entry, lanes }: { entry: TimelineEntry; lanes: AgentKey[] }) {
  const { error, run } = useAction();
  const own = laneOf(entry);
  const handoff = entry.kind === 'handoff';
  return (
    <li className="group flex pl-1 hover:bg-hover">
      <div aria-hidden className={`relative shrink-0 ${GUTTER[lanes.length - 1] ?? 'w-6'}`}>
        {lanes.map((lane, index) => (
          <span
            key={lane}
            className={`absolute inset-y-0 border-l opacity-50 ${LANE_X[index] ?? ''} ${AGENTS[lane].line}`}
          />
        ))}
        {handoff && lanes.length > 1 && (
          <span className={`absolute top-3.5 right-1 left-2 border-t-2 ${AGENTS[own].line}`} />
        )}
        <span
          className={`absolute top-3.5 size-2.5 -translate-1/2 ${LANE_X[lanes.indexOf(own)] ?? ''} ${
            AGENTS[own].fill
          } ${handoff ? 'rotate-45' : 'rounded-full'}`}
        />
      </div>
      {entry.kind === 'session' ? (
        <div className="min-w-0 flex-1 py-1 pr-2">
          <button
            type="button"
            className="block w-full cursor-pointer truncate text-left"
            title={entry.session.title}
            onClick={() => {
              const { sessionId, title } = entry.session;
              run(() => send({ method: 'openConversation', sessionId, title }));
            }}
          >
            {entry.session.title}
          </button>
          <div className="flex justify-between gap-2 text-muted">
            <span className="truncate">
              <span className="sr-only">{AGENTS[own].name}, </span>
              {entry.session.author !== null && `${entry.session.author}, `}
              {entry.session.shared && 'Shared, '}
              <Time at={entry.at} />, {count(entry.session.messages, 'message')}
              {entry.session.gitBranch !== null && `, on ${entry.session.gitBranch}`}
            </span>
            {entry.session.author === null && (
              <span className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                <Button
                  tone="plain"
                  aria-label={`Remove ${entry.session.title}`}
                  onClick={() => {
                    run(() =>
                      send({ method: 'deleteSession', sessionId: entry.session.sessionId }),
                    );
                  }}
                >
                  Remove
                </Button>
              </span>
            )}
          </div>
          <Problem message={error} />
        </div>
      ) : (
        <details className="min-w-0 flex-1 py-1 pr-2">
          <summary className="cursor-pointer list-none">
            <span className="block truncate font-semibold">Handoff: {entry.handoff.title}</span>
            <span className="text-muted">
              From {entry.handoff.author !== null && `${entry.handoff.author}, `}
              {own === 'other' ? entry.handoff.createdBy : AGENTS[own].name}, <Time at={entry.at} />
            </span>
          </summary>
          <p className="py-2 break-words whitespace-pre-wrap">{entry.handoff.body}</p>
        </details>
      )}
    </li>
  );
}
