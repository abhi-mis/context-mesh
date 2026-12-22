import { useEffect, useState } from 'react';
import { Import } from './Import.js';
import { Memories, MemoryItem } from './Memories.js';
import type { Overview, Results } from './protocol.js';
import { send, useAction, useData } from './rpc.js';
import { Settings } from './Settings.js';
import { Team } from './Team.js';
import { Timeline } from './Timeline.js';
import { AGENTS, Button, Empty, Problem, Time, agentKey, count, fieldClass } from './ui.js';

const TABS = ['Timeline', 'Memories', 'Team', 'Import', 'Settings'] as const;
type Tab = (typeof TABS)[number];

export function Sidebar() {
  const { data: overview, error } = useData('overview');
  const [tab, setTab] = useState<Tab>('Timeline');
  const [query, setQuery] = useState('');
  if (error !== null) return <Problem message={error} />;
  if (overview === undefined) return null;
  if (overview === null) {
    return (
      <Empty title="No folder open">
        <p>Open a project folder to see its memory.</p>
      </Empty>
    );
  }
  return (
    <>
      <header className="space-y-2 px-3 pt-2">
        <div className="flex items-baseline justify-between gap-2">
          <h1 className="truncate font-semibold" title={overview.folder}>
            {overview.project.name}
          </h1>
          {overview.folders > 1 && (
            <Button tone="plain" onClick={() => void send({ method: 'selectFolder' })}>
              Change folder
            </Button>
          )}
        </div>
        <input
          type="search"
          aria-label="Search conversations and memories"
          placeholder="Search conversations and memories"
          className={fieldClass}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
      </header>
      {query.trim() === '' ? (
        <>
          <nav
            aria-label="Sections"
            className="mb-3 flex flex-wrap gap-x-3 border-b border-line px-3 pt-2"
          >
            {TABS.map((name) => (
              <button
                key={name}
                type="button"
                aria-current={tab === name ? 'page' : undefined}
                className="cursor-pointer border-b border-transparent pb-1 text-muted hover:text-fg aria-[current]:border-fg aria-[current]:text-fg"
                onClick={() => {
                  setTab(name);
                }}
              >
                {name}
              </button>
            ))}
          </nav>
          <main>
            {overview.mergeable.map((other) => (
              <MergeNotice key={other.id} other={other} />
            ))}
            {tab === 'Timeline' && (
              <Timeline
                onImport={() => {
                  setTab('Import');
                }}
              />
            )}
            {tab === 'Memories' && <Memories overview={overview} />}
            {tab === 'Team' && <Team />}
            {tab === 'Import' && <Import />}
            {tab === 'Settings' && <Settings overview={overview} />}
          </main>
        </>
      ) : (
        <SearchResults query={query.trim()} overview={overview} />
      )}
    </>
  );
}

function MergeNotice({ other }: { other: Overview['mergeable'][number] }) {
  const { busy, error, run } = useAction();
  return (
    <div className="mx-3 mb-3 space-y-2 bg-notice px-3 py-2">
      <p>
        {count(other.sessions, 'conversation')} and {count(other.memories, 'memory', 'memories')}{' '}
        from this folder are filed separately, under &quot;{other.name}&quot;. This happens when a
        folder gets a Git repository or remote.
      </p>
      <Button
        disabled={busy}
        onClick={() => {
          run(() => send({ method: 'merge', projectId: other.id }));
        }}
      >
        Combine
      </Button>
      <Problem message={error} />
    </div>
  );
}

function SearchResults({ query, overview }: { query: string; overview: Overview }) {
  const [results, setResults] = useState<Results['search'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    // Wait for a pause in typing.
    const timer = setTimeout(() => {
      send({ method: 'search', query }).then(
        (found) => {
          if (!active) return;
          setResults(found);
          setError(null);
        },
        (reason: unknown) => {
          if (active) setError(reason instanceof Error ? reason.message : 'Search failed.');
        },
      );
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);

  if (error !== null) return <Problem message={error} />;
  if (!results) return null;
  const { memories, conversations } = results;
  if (memories.length + conversations.length === 0) {
    return (
      <Empty title="Nothing found">
        <p>Search matches whole words. Try a file name, a ticket number or another word.</p>
      </Empty>
    );
  }
  return (
    <main className="pt-3">
      <ul>
        {memories.map((memory) => (
          <MemoryItem key={memory.id} memory={memory} overview={overview} />
        ))}
        {conversations.map((hit, index) => (
          <li key={index} className="border-t border-line hover:bg-hover">
            <button
              type="button"
              className="w-full cursor-pointer px-3 py-2 text-left"
              onClick={() => {
                const title = hit.sessionTitle ?? 'Conversation';
                void send({ method: 'openConversation', sessionId: hit.sessionId, title });
              }}
            >
              <span className="line-clamp-3 break-words">{hit.text}</span>
              <span className="flex items-center gap-1.5 text-muted">
                <span
                  aria-hidden
                  className={`size-2 rounded-full ${AGENTS[agentKey(hit.agent)].fill}`}
                />
                <span className="truncate">
                  {hit.author !== null && `${hit.author}, `}
                  {hit.sessionTitle ?? AGENTS[agentKey(hit.agent)].name},{' '}
                  <Time at={hit.timestamp} />
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
