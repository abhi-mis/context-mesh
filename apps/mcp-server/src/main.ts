#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter } from '@contextmesh/adapters';
import {
  IngestionEngine,
  ProjectResolver,
  canonicalPath,
  defaultDataDir,
  readGitInfo,
  readWorkingState,
} from '@contextmesh/core';
import { ProjectMemory } from '@contextmesh/memory';
import { Redactor } from '@contextmesh/security';
import { ContextStore } from '@contextmesh/storage';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer, type WorkingCopy } from './server.js';

/** Consecutive tool calls reuse the project and transcripts read by the first. */
const REFRESH_INTERVAL_MS = 5000;

const { values } = parseArgs({ options: { path: { type: 'string', default: '.' } } });
const directory = canonicalPath(values.path);

const store = new ContextStore(join(defaultDataDir(), 'contextmesh.db'));
const redactor = new Redactor();
const resolver = new ProjectResolver(store);
const engine = new IngestionEngine(store, resolver, redactor);
const adapters = [new ClaudeCodeAdapter(), new CodexAdapter(), new AntigravityAdapter()];

let current: { readonly at: number; readonly memory: Promise<ProjectMemory> } | null = null;

function open(): Promise<ProjectMemory> {
  if (current === null || Date.now() - current.at > REFRESH_INTERVAL_MS) {
    current = { at: Date.now(), memory: refresh() };
  }
  return current.memory;
}

/** Catches up with sessions the user already imported, so other assistants' work is current. */
async function refresh(): Promise<ProjectMemory> {
  const { project } = await resolver.resolve(directory);
  try {
    const { failures } = await engine.syncImported(adapters, project.id);
    for (const failure of failures)
      log(`could not update ${failure.nativeSessionId}`, failure.error);
  } catch (error) {
    log('could not look for new messages', error);
  }
  return new ProjectMemory(store, redactor, project);
}

/** stdout carries the protocol. Messages may quote conversations, so only names are logged. */
function log(message: string, error: unknown): void {
  console.error(
    `contextmesh: ${message} (${error instanceof Error ? error.name : 'unknown error'})`,
  );
}

async function readWorkingCopy(): Promise<WorkingCopy | null> {
  const [git, state] = await Promise.all([readGitInfo(directory), readWorkingState(directory)]);
  return git && state && { root: git.root, ...state };
}

const handle = serveStdio(() => createServer(open, readWorkingCopy), {
  onerror: (error) => {
    log('protocol error', error);
  },
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void handle.close().finally(() => {
      store.close();
      process.exit(0);
    });
  });
}
