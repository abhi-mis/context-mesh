import { useCallback, useEffect, useState } from 'react';
import type { Method, Reply, Request, Results } from './protocol.js';

interface VsCodeApi {
  postMessage(message: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const pending = new Map<number, { resolve: (value: never) => void; reject: (e: Error) => void }>();
const listeners = new Set<() => void>();
let nextId = 1;

window.addEventListener('message', (event: MessageEvent<Reply>) => {
  const reply = event.data;
  if ('event' in reply) {
    listeners.forEach((listener) => {
      listener();
    });
    return;
  }
  const waiting = pending.get(reply.id);
  pending.delete(reply.id);
  if (reply.ok) waiting?.resolve(reply.result as never);
  else waiting?.reject(new Error(reply.error));
});

export function send<M extends Method>(
  request: Extract<Request, { method: M }>,
): Promise<Results[M]> {
  return new Promise<Results[M]>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    vscode.postMessage({ id, request });
  });
}

/** Loads data, and loads it again whenever the extension reports a change. */
export function useData<M extends 'overview' | 'timeline' | 'memories' | 'available' | 'team'>(
  method: M,
) {
  const [data, setData] = useState<Results[M]>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const load = (): void => {
      send<M>({ method } as Extract<Request, { method: M }>).then(
        (result) => {
          if (!active) return;
          setData(() => result);
          setError(null);
        },
        (reason: unknown) => {
          if (active) setError(messageOf(reason));
        },
      );
    };
    load();
    listeners.add(load);
    return () => {
      active = false;
      listeners.delete(load);
    };
  }, [method]);
  return { data, error };
}

/** Runs an action once at a time, and keeps its error for display. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    action()
      .catch((reason: unknown) => {
        setError(messageOf(reason));
      })
      .finally(() => {
        setBusy(false);
      });
  }, []);
  return { busy, error, run };
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : 'Something went wrong.';
}
