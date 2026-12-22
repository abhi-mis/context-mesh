import { useState } from 'react';
import type { AgentStatus, Overview } from './protocol.js';
import { send, useAction } from './rpc.js';
import { Button, Problem, count, fieldClass } from './ui.js';

const CONNECTION: Record<AgentStatus['connection'], (file: string) => string> = {
  connected: (file) => `Set up in ${file}`,
  outdated: (file) => `The entry in ${file} is out of date`,
  foreign: (file) => `Set up by hand in ${file}`,
  none: () => 'Not connected',
  unreadable: (file) => `${file} could not be read, so it was left alone`,
};

export function Settings({ overview }: { overview: Overview }) {
  const { busy, error, run } = useAction();
  const { options, project } = overview;
  return (
    <div className="space-y-6 px-3 pb-6">
      <Problem message={error} />
      <section className="space-y-2">
        <h2 className="font-semibold">Assistants</h2>
        <p className="text-muted">
          A connected assistant can read this project&apos;s conversations and memories, and add
          memories. What it reads is sent to its provider.
        </p>
        <ul className="space-y-2">
          {overview.agents.map((agent) => (
            <li key={agent.agentId} className="grid grid-cols-[1fr_auto] items-center gap-x-2">
              <span className="min-w-0">
                {agent.name} {agent.version}
              </span>
              <span className="flex shrink-0 gap-3">
                {(agent.connection === 'none' || agent.connection === 'outdated') && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      run(() => send({ method: 'connect', agentId: agent.agentId }));
                    }}
                  >
                    {agent.connection === 'none' ? 'Connect' : 'Update'}
                  </Button>
                )}
                {(agent.connection === 'connected' || agent.connection === 'outdated') && (
                  <Button
                    tone="plain"
                    disabled={busy}
                    onClick={() => {
                      run(() => send({ method: 'disconnect', agentId: agent.agentId }));
                    }}
                  >
                    Disconnect
                  </Button>
                )}
              </span>
              <span className="col-span-2 break-words text-muted">
                {agent.detected ? CONNECTION[agent.connection](agent.configFile) : 'Not found here'}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Privacy</h2>
        <p className="text-muted">
          Everything is private and stored on this computer, unencrypted. These settings apply to
          all projects.
        </p>
        <Toggle
          label="Add new messages of imported conversations automatically"
          checked={options.autoSync}
          onChange={(autoSync) => {
            run(() => send({ method: 'configure', options: { autoSync } }));
          }}
        />
        <Toggle
          label="Also store tool output, such as file contents and command results"
          checked={options.storeToolOutput}
          onChange={(storeToolOutput) => {
            run(() => send({ method: 'configure', options: { storeToolOutput } }));
          }}
        />
        <Retention
          key={options.retentionDays}
          days={options.retentionDays}
          onSave={(retentionDays) => {
            run(() => send({ method: 'configure', options: { retentionDays } }));
          }}
        />
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Project</h2>
        <Rename
          key={project.name}
          name={project.name}
          onSave={(name) => {
            run(() => send({ method: 'rename', name }));
          }}
        />
        <p className="break-words text-muted">
          {count(overview.sessions, 'conversation')} and{' '}
          {count(overview.memories, 'memory', 'memories')}, stored in {overview.databasePath}
        </p>
        <Button
          tone="danger"
          disabled={busy}
          onClick={() => {
            run(() => send({ method: 'deleteProject' }));
          }}
        >
          Delete everything stored about this project
        </Button>
      </section>
    </div>
  );
}

function Toggle(props: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start gap-2">
      <input
        type="checkbox"
        className="mt-0.5 accent-action"
        checked={props.checked}
        onChange={(event) => {
          props.onChange(event.target.checked);
        }}
      />
      {props.label}
    </label>
  );
}

function Retention({ days, onSave }: { days: number; onSave: (days: number) => void }) {
  const [value, setValue] = useState(String(days));
  const parsed = /^\d{1,5}$/.test(value) ? Number(value) : null;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (parsed !== null) onSave(parsed);
      }}
    >
      <label htmlFor="retention">
        Days without activity before a conversation is deleted (0 keeps all)
      </label>
      <span className="mt-1 flex gap-2">
        <input
          id="retention"
          type="number"
          min={0}
          max={36_500}
          className={fieldClass}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
        <Button type="submit" disabled={parsed === null || parsed === days}>
          Save
        </Button>
      </span>
    </form>
  );
}

function Rename({ name, onSave }: { name: string; onSave: (name: string) => void }) {
  const [value, setValue] = useState(name);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave(value);
      }}
    >
      <label htmlFor="project-name">Name</label>
      <span className="mt-1 flex gap-2">
        <input
          id="project-name"
          className={fieldClass}
          maxLength={100}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
        <Button type="submit" disabled={value.trim() === '' || value === name}>
          Rename
        </Button>
      </span>
    </form>
  );
}
