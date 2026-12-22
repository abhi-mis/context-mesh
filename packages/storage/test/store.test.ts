import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  LOCAL_PRIVATE,
  deterministicId,
  sessionIdFor,
  type AgentEvent,
  type Project,
  type Session,
} from '@contextmesh/contracts';
import { ContextStore, MIGRATIONS, toFtsQuery } from '@contextmesh/storage';
import { tempDir } from '../../../tests/support/temp-dir.js';

const checkpoint = { sourcePath: '/t.jsonl', cursor: 'c1' };

function open(path = ':memory:'): ContextStore {
  const store = new ContextStore(path);
  onTestFinished(() => {
    store.close();
  });
  return store;
}

function project(name: string): Project {
  return { id: name, name, identityKind: 'local-path', identityKey: `/${name}` };
}

function session(projectId: string, native = `s-${projectId}`): Session {
  return {
    id: sessionIdFor('claude-code', native),
    agentId: 'claude-code',
    nativeSessionId: native,
    projectId,
    title: null,
    cwd: `/${projectId}`,
    gitBranch: null,
    agentVersion: null,
    startedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ownership: LOCAL_PRIVATE,
  };
}

function event(owner: Session, n: number, text: string, extra: Partial<AgentEvent> = {}) {
  return {
    schemaVersion: 1,
    id: deterministicId(owner.id, String(n)),
    sessionId: owner.id,
    type: 'message.user',
    timestamp: '2026-01-01T00:00:00.000Z',
    text,
    truncated: false,
    provenance: {
      agentId: 'claude-code',
      agentVersion: null,
      adapterVersion: '1',
      nativeSessionId: owner.nativeSessionId,
      nativeRecordId: `r${n}`,
      sourcePath: '/t.jsonl',
      sourcePosition: n,
      blockIndex: 0,
    },
    ...extra,
  } as AgentEvent;
}

function seed(store: ContextStore, name: string, ...texts: string[]): Session {
  store.upsertProject(project(name));
  const s = session(name);
  store.commitBatch(
    s,
    texts.map((text, n) => event(s, n, text)),
    checkpoint,
  );
  return s;
}

describe('ContextStore', () => {
  it('persists across reopening and migrates only once', () => {
    const path = join(tempDir(), 'nested', 'x.db');
    const first = new ContextStore(path);
    const s = seed(first, 'p', 'hello');
    first.close();
    const second = open(path);
    expect(second.schemaVersion()).toBe(MIGRATIONS.length);
    expect(second.getSessionEvents(s.id)).toEqual([event(s, 0, 'hello')]);
    expect(second.getCheckpoint(s.id)).toEqual(checkpoint);
  });

  it('upgrades a version 1 database without losing data', () => {
    const path = join(tempDir(), 'x.db');
    const db = new DatabaseSync(path);
    db.exec(MIGRATIONS[0]?.sql ?? '');
    db.exec("PRAGMA user_version = 1; INSERT INTO projects VALUES ('p', 'p', 'local-path', '/p')");
    db.close();
    const store = open(path);
    expect(store.schemaVersion()).toBe(MIGRATIONS.at(-1)?.version);
    expect(store.getProject('p')?.name).toBe('p');
    expect(store.listMemories('p')).toEqual([]);
  });

  it('refuses a database from a newer version', () => {
    const path = join(tempDir(), 'x.db');
    const db = new DatabaseSync(path);
    db.exec('PRAGMA user_version = 999');
    db.close();
    expect(() => new ContextStore(path)).toThrow(/newer/);
  });

  it('ignores events that already exist', () => {
    const store = open();
    const s = seed(store, 'p', 'one');
    const events = [event(s, 0, 'one'), event(s, 1, 'two')];
    expect(store.commitBatch(s, events, checkpoint)).toBe(1);
    expect(store.getSessionEvents(s.id).map((e) => e.text)).toEqual(['one', 'two']);
  });

  it('rolls back events, session and checkpoint together', () => {
    const store = open();
    store.upsertProject(project('p'));
    const s = session('p');
    const foreign = { ...event(s, 1, 'x'), sessionId: 'other' };
    expect(() => store.commitBatch(s, [event(s, 0, 'ok'), foreign], checkpoint)).toThrow(/belong/);
    expect(store.getSession(s.id)).toBeNull();
    expect(store.stats().events).toBe(0);
    expect(store.getCheckpoint(s.id)).toBeNull();
  });

  it('isolates projects in search', () => {
    const store = open();
    seed(store, 'a', 'shared keyword alpha');
    seed(store, 'b', 'shared keyword beta');
    expect(store.search('a', 'keyword').map((h) => h.event.text)).toEqual(['shared keyword alpha']);
    expect(store.search('a', 'beta')).toEqual([]);
    expect(store.search('missing', 'keyword')).toEqual([]);
  });

  it('treats FTS syntax in queries literally', () => {
    const store = open();
    seed(store, 'p', 'ticket EL-343 is "done"', 'ticket 343 EL');
    expect(store.search('p', 'EL-343')).toHaveLength(1);
    expect(store.search('p', '"done"')).toHaveLength(1);
    expect(store.search('p', 'NOT OR ( * text:')).toEqual([]);
    expect(toFtsQuery(' -- * ')).toBeNull();
    expect(store.search('p', 'ticket nonsense', { match: 'any' })).toHaveLength(2);
  });

  it('ignores common words when any term is enough, unless there is nothing else', () => {
    expect(toFtsQuery('Why is the cache off?', 'any')).toBe('"cache" OR "off?"');
    expect(toFtsQuery('Why is the cache off?')).toBe('"Why" "is" "the" "cache" "off?"');
    expect(toFtsQuery('what is it?', 'any')).toBe('"what" OR "is" OR "it?"');
  });

  it('filters by type, file and time, and ranks recent matches first', () => {
    const store = open();
    store.upsertProject(project('p'));
    const s = session('p');
    const recent = new Date().toISOString();
    store.commitBatch(
      s,
      [
        event(s, 0, 'login bug', { timestamp: '2020-01-01T00:00:00.000Z' }),
        event(s, 1, 'login bug', { timestamp: recent }),
        event(s, 2, 'login bug', {
          type: 'tool.call',
          toolName: 'Edit',
          toolUseId: 't',
          filePaths: ['/src/Auth.ts'],
        }),
      ],
      checkpoint,
    );
    const positions = (options: Parameters<ContextStore['search']>[2]) =>
      store.search('p', 'login', options).map((h) => h.event.provenance.sourcePosition);
    expect(positions({ types: ['message.user'] })).toEqual([1, 0]);
    expect(positions({ since: recent })).toEqual([1]);
    expect(positions({ file: 'auth.ts' })).toEqual([2]);
    expect(positions({ limit: 1 })).toHaveLength(1);
    expect(positions({ agentId: 'codex' })).toEqual([]);
  });

  it('merges projects without losing sessions or memories', () => {
    const store = open();
    const moved = seed(store, 'old', 'needle');
    seed(store, 'new', 'other');
    store.setProjectMapping('/old', project('old'));
    store.saveMemory({
      schemaVersion: 1,
      id: 'm',
      projectId: 'old',
      kind: 'fact',
      title: 'T',
      body: 'needle',
      createdBy: 'x',
      createdAt: '2026-01-01T00:00:00.000Z',
      ownership: LOCAL_PRIVATE,
    });
    store.mergeProjects('old', project('new'));
    expect(store.getProject('old')).toBeNull();
    expect(store.getSession(moved.id)?.projectId).toBe('new');
    expect(store.search('new', 'needle')).toHaveLength(1);
    expect(store.searchMemories('new', 'needle', 5)).toHaveLength(1);
    expect(store.findProjectMapping('/old')?.id).toBe('new');
    store.renameProject('new', 'Renamed');
    expect(store.getProject('new')?.name).toBe('Renamed');
    expect(() => {
      store.mergeProjects('new', project('new'));
    }).toThrow();
  });

  it('resolves mappings by longest containing path', () => {
    const store = open();
    store.setProjectMapping('/work', project('outer'));
    store.setProjectMapping('/work/inner', project('inner'));
    expect(store.findProjectMapping('/work/inner/src')?.id).toBe('inner');
    expect(store.findProjectMapping('/work/other')?.id).toBe('outer');
    expect(store.findProjectMapping('/workshop')).toBeNull();
  });

  it('deletes a project completely, including from the files on disk', () => {
    const dir = tempDir();
    const store = open(join(dir, 'x.db'));
    const doomed = seed(store, 'a', 'zebrafish conversation');
    seed(store, 'b', 'unrelated');
    expect(store.deleteProject('a')).toBe(true);
    expect(store.getSession(doomed.id)).toBeNull();
    expect(store.stats().events).toBe(1);
    for (const file of ['x.db', 'x.db-wal']) {
      expect(readFileSync(join(dir, file)).includes('zebrafish')).toBe(false);
    }
  });

  it('lists only sessions inactive since the cutoff', () => {
    const store = open();
    const s = seed(store, 'p', 'x');
    expect(store.listSessionsInactiveSince('2026-06-01')).toHaveLength(1);
    expect(store.listSessionsInactiveSince('2025-06-01')).toEqual([]);
    expect(store.deleteSession(s.id)).toBe(true);
    expect(store.deleteSession(s.id)).toBe(false);
  });
});
