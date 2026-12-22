import { useState } from 'react';
import { SAVABLE_KINDS, type MemoryView, type Overview, type Shared } from './protocol.js';
import { send, useAction, useData } from './rpc.js';
import { Button, Empty, Problem, Time, fieldClass } from './ui.js';

const KIND_NAMES: Record<MemoryView['kind'], string> = {
  decision: 'Decision',
  fact: 'Fact',
  convention: 'Convention',
  'bug-resolution': 'Bug fix',
  'failed-approach': 'Failed approach',
  task: 'Open task',
  handoff: 'Handoff',
};

export function Memories({ overview }: { overview: Overview }) {
  const { data, error } = useData('memories');
  const [adding, setAdding] = useState(false);
  if (error !== null) return <Problem message={error} />;
  if (!data) return null;
  return (
    <>
      {adding ? (
        <MemoryForm
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : (
        <div className="px-3 pb-2">
          <Button
            onClick={() => {
              setAdding(true);
            }}
          >
            Add memory
          </Button>
        </div>
      )}
      {data.length === 0 && !adding && (
        <Empty title="Nothing saved yet">
          <p>
            Memories are short notes every connected assistant can find, such as a decision and the
            reason for it. Add one here, or ask an assistant to save it.
          </p>
        </Empty>
      )}
      <ul>
        {data.map((memory) => (
          <MemoryItem key={memory.id} memory={memory} overview={overview} />
        ))}
      </ul>
    </>
  );
}

export function MemoryItem({ memory, overview }: { memory: MemoryView; overview: Overview }) {
  const { busy, error, run } = useAction();
  return (
    <li className="border-t border-line px-3 py-2">
      <details>
        <summary className="cursor-pointer list-none">
          <span className="block font-semibold break-words">{memory.title}</span>
          <span className="text-muted">
            {KIND_NAMES[memory.kind]}, by {memory.author !== null && `${memory.author}, `}
            {memory.createdBy}, {memory.shared !== null && 'shared, '}
            <Time at={memory.createdAt} />
          </span>
        </summary>
        <p className="py-2 break-words whitespace-pre-wrap">{memory.body}</p>
        {memory.author === null ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {(overview.canShare || memory.shared !== null) && (
              <label className="flex items-center gap-2">
                <span className="shrink-0">Visible to</span>
                <select
                  className={fieldClass}
                  disabled={busy}
                  value={memory.shared ?? 'private'}
                  onChange={(event) => {
                    const { value } = event.target;
                    const scope: Shared =
                      value === 'project' || value === 'workspace' ? value : null;
                    run(() => send({ method: 'shareMemory', id: memory.id, scope }));
                  }}
                >
                  <option value="private">Only me</option>
                  <option value="project">Team, this project</option>
                  <option value="workspace">Team, all projects</option>
                </select>
              </label>
            )}
            <Button
              tone="danger"
              onClick={() => {
                run(() => send({ method: 'deleteMemory', id: memory.id }));
              }}
            >
              Delete memory
            </Button>
          </div>
        ) : (
          memory.canRemove && (
            <Button
              tone="danger"
              disabled={busy}
              onClick={() => {
                run(() => send({ method: 'teamRemoveItem', kind: 'memory', id: memory.id }));
              }}
            >
              Remove for the whole team
            </Button>
          )
        )}
      </details>
      <Problem message={error} />
    </li>
  );
}

function MemoryForm({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<(typeof SAVABLE_KINDS)[number]>('decision');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const { busy, error, run } = useAction();
  return (
    <form
      className="space-y-2 px-3 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        run(async () => {
          await send({ method: 'saveMemory', kind, title, body });
          onClose();
        });
      }}
    >
      <label className="block">
        Type
        <select
          className={fieldClass}
          value={kind}
          onChange={(event) => {
            const next = SAVABLE_KINDS.find((k) => k === event.target.value);
            if (next) setKind(next);
          }}
        >
          {SAVABLE_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_NAMES[k]}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        Title
        <input
          className={fieldClass}
          required
          maxLength={200}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </label>
      <label className="block">
        Explanation, including the reason
        <textarea
          className={fieldClass}
          required
          rows={5}
          maxLength={10_000}
          value={body}
          onChange={(event) => {
            setBody(event.target.value);
          }}
        />
      </label>
      <div className="flex gap-2">
        <Button tone="main" type="submit" disabled={busy}>
          Save memory
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
      <Problem message={error} />
    </form>
  );
}
