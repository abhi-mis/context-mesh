import { describe, expect, it, onTestFinished } from 'vitest';
import type { Project } from '@contextmesh/contracts';
import { ProjectMemory } from '@contextmesh/memory';
import { Redactor } from '@contextmesh/security';
import { ContextStore } from '@contextmesh/storage';

const project = (id: string): Project => ({
  id,
  name: id,
  identityKind: 'local-path',
  identityKey: `/${id}`,
});

function setup() {
  const store = new ContextStore(':memory:');
  onTestFinished(() => {
    store.close();
  });
  const memory = (id: string) => new ProjectMemory(store, new Redactor(), project(id));
  return { store, a: memory('a'), b: memory('b') };
}

const note = {
  kind: 'decision',
  title: 'Use SQLite',
  body: 'No native modules',
  createdBy: 'x',
} as const;

describe('ProjectMemory', () => {
  it('saves once, finds by any word but ranks full matches first', () => {
    const { store, a } = setup();
    const first = a.save(note);
    expect(a.save(note)).toEqual(first);
    expect(store.stats().memories).toBe(1);
    a.save({ ...note, title: 'Use WAL', body: 'SQLite concurrency' });
    expect(a.search('why sqlite concurrency').memories.map((m) => m.title)).toEqual([
      'Use WAL',
      'Use SQLite',
    ]);
    expect(a.search('sqlite', 1).memories).toHaveLength(1);
  });

  it('never exposes another project', () => {
    const { a, b } = setup();
    a.save(note);
    const { id } = a.createHandoff({ title: 'T', summary: 'S', nextSteps: ['n'], createdBy: 'x' });
    expect(b.search('sqlite').memories).toEqual([]);
    expect(b.getHandoff()).toBeNull();
    expect(b.getHandoff(id)).toBeNull();
    expect(b.context()).toMatchObject({ latestHandoff: null, knowledge: [], recentSessions: [] });
  });

  it('redacts what assistants save', () => {
    const { a } = setup();
    const saved = a.save({ ...note, body: 'DB_PASSWORD=hunter2hunter2' });
    expect(saved.body).toBe('DB_PASSWORD=[REDACTED:secret-assignment]');
  });

  it('resumes the handoff of a teammate, but not one from another project', () => {
    const { store, a } = setup();
    a.save(note); // Stores the project.
    const link = { projectId: 'a', server: 'https://x', userId: 'me', workspaceId: 'w' };
    store.team.link({
      ...link,
      workspaceName: 'W',
      remoteId: 'r1',
      remoteName: 'a',
      role: 'member',
    });
    const handoff = (id: string, project_id: string, created_at: string) => ({
      owner_id: '00000000-0000-4000-8000-000000000001',
      id,
      project_id,
      kind: 'handoff' as const,
      title: id,
      body: '',
      created_by: 'codex',
      created_at,
      workspace_wide: true,
    });
    store.team.putContent('r1', {
      members: [],
      sessions: [],
      tasks: [],
      memories: [
        handoff('elsewhere', 'r2', '2026-03-01T00:00:00.000Z'),
        handoff('here', 'r1', '2026-02-01T00:00:00.000Z'),
      ],
    });
    const memory = new ProjectMemory(store, new Redactor(), project('a'));
    expect(memory.getHandoff()?.title).toBe('here');
    expect(memory.memories({ kinds: ['handoff'] })).toHaveLength(2);
    memory.createHandoff({ title: 'Mine', summary: 'S', nextSteps: [], createdBy: 'x' });
    expect(memory.getHandoff()?.title).toBe('Mine');
  });

  it('keeps handoffs apart from knowledge and resumes the latest', () => {
    const { a } = setup();
    const knowledge = a.save(note);
    const base = { summary: 'Half done', nextSteps: ['Test'], files: ['a.ts'], createdBy: 'x' };
    const first = a.createHandoff({ ...base, title: 'First' });
    a.createHandoff({ ...base, title: 'Second' });
    expect(a.getHandoff()?.title).toBe('Second');
    expect(a.getHandoff(first.id)?.body).toBe(
      'Half done\n\n## Next steps\n\n- Test\n\n## Files\n\n- a.ts',
    );
    expect(a.getHandoff(knowledge.id)).toBeNull();
    expect(a.context().knowledge.map((m) => m.id)).toEqual([knowledge.id]);
  });
});
