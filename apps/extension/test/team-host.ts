import type { TeamServer } from '@contextmesh/collaboration';
import type { TeamHost } from '../src/team.js';

/** An IDE's side of the team features, with the state a test may want to look at. */
export function teamHost(fetch: typeof globalThis.fetch, initial: TeamServer | null = null) {
  const secrets = new Map<string, string>();
  const state = { server: initial, browser: [] as string[], clipboard: '' };
  const host: TeamHost = {
    server: () => state.server,
    setServer: (server) => {
      state.server = server;
      return Promise.resolve();
    },
    secrets: {
      getItem: (key) => Promise.resolve(secrets.get(key) ?? null),
      setItem: (key, value) => {
        secrets.set(key, value);
        return Promise.resolve();
      },
      removeItem: (key) => {
        secrets.delete(key);
        return Promise.resolve();
      },
    },
    databaseScript: () => Promise.resolve('create schema private;'),
    returnAddress: 'vscode://contextmesh.contextmesh/auth',
    scheme: 'vscode',
    openBrowser: (url) => {
      state.browser.push(url);
      return Promise.resolve();
    },
    copy: (text) => {
      state.clipboard = text;
      return Promise.resolve();
    },
    fetch,
  };
  return { host, state };
}

/** Fails the test if anything uses the network although no team server is set. */
export function offlineTeamHost(): TeamHost {
  return teamHost(() => {
    throw new Error('The network was used');
  }).host;
}
