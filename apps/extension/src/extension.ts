import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter } from '@contextmesh/adapters';
import { isPublicKey, parseServerUrl, type TeamServer } from '@contextmesh/collaboration';
import { canonicalPath, defaultDataDir } from '@contextmesh/core';
import { ContextStore } from '@contextmesh/storage';
import { EnvelopeSchema, type Options, type Reply } from '@contextmesh/webview/protocol';
import * as vscode from 'vscode';
import { Backend, describeError, type Host } from './backend.js';
import { UserError } from './errors.js';

const SYNC_INTERVAL_MS = 30_000;
const TEAM_INTERVAL_MS = 15_000;
const REQUEST_INTERVAL_MS = 1000;
const PRUNE_INTERVAL_MS = 86_400_000;
const FOLDER_KEY = 'contextmesh.folder';

type View = { readonly kind: 'sidebar' } | { readonly kind: 'conversation'; readonly id: string };

/** Exposed to integration tests only. */
export interface TestApi {
  readonly backend: Backend;
  /** Resolves once a webview has rendered and made its first request. */
  readonly webviewReady: Promise<void>;
  answerConfirmations(answer: boolean): void;
  /** Addresses that would have been opened in the browser. */
  readonly openedInBrowser: readonly string[];
  /** Instead of the clipboard, which belongs to whoever uses the computer. */
  readonly copied: readonly string[];
  handleUri(uri: vscode.Uri): Promise<void>;
}

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  try {
    return start(context);
  } catch (error) {
    // Typically a database written by a newer version in another IDE. Without this the view would
    // stay empty and give no reason.
    const reason = error instanceof Error ? error.message : 'unknown error';
    const message = `ContextMesh could not start: ${reason}`;
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider('contextmesh.sidebar', {
        resolveWebviewView: (view) => {
          view.webview.html = renderFailure(message);
        },
      }),
    );
    void vscode.window.showErrorMessage(message);
    return undefined;
  }
}

function start(context: vscode.ExtensionContext): TestApi | undefined {
  const testing = context.extensionMode === vscode.ExtensionMode.Test;
  const databasePath = join(defaultDataDir(), 'contextmesh.db');
  const store = new ContextStore(databasePath);
  const serverPath = installServer(context);
  const views = new Set<vscode.Webview>();
  let forcedAnswer: boolean | null = null;
  const openedInBrowser: string[] = [];
  const copied: string[] = [];
  let markReady = (): void => undefined;
  const webviewReady = new Promise<void>((done) => (markReady = done));

  const host: Host = {
    folder: () => {
      const folders = localFolders();
      const chosen = context.workspaceState.get<string>(FOLDER_KEY);
      return folders.find((path) => path === chosen) ?? folders[0] ?? null;
    },
    folderCount: () => localFolders().length,
    options: readOptions,
    configure: async (options) => {
      const configuration = vscode.workspace.getConfiguration('contextmesh');
      for (const [key, value] of Object.entries(options)) {
        if (value === undefined) continue;
        await configuration.update(key, value, vscode.ConfigurationTarget.Global);
      }
    },
    selectFolder: async () => {
      const path = await vscode.window.showQuickPick(localFolders(), {
        placeHolder: 'Show the memory of which folder?',
      });
      if (path !== undefined) await context.workspaceState.update(FOLDER_KEY, path);
    },
    openConversation: (id, title) => {
      const panel = vscode.window.createWebviewPanel(
        'contextmesh.conversation',
        title.length > 40 ? `${title.slice(0, 40)}…` : title,
        vscode.ViewColumn.Active,
        webviewOptions(context),
      );
      panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.svg');
      attach(panel.webview, { kind: 'conversation', id }, panel.onDidDispose);
    },
    confirm: async (message, detail, action) =>
      forcedAnswer ??
      (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action,
    // The IDE's own binary runs the server, so users need not install Node.js.
    serverCommand: (folder) => ({
      command: process.execPath,
      args: [serverPath, '--path', folder],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }),
    changed: () => {
      for (const view of views) void view.postMessage({ event: 'changed' } satisfies Reply);
    },
    team: {
      server: readTeamServer,
      setServer: async (server) => {
        const configuration = vscode.workspace.getConfiguration('contextmesh.team');
        await configuration.update(
          'publishableKey',
          server?.key,
          vscode.ConfigurationTarget.Global,
        );
        await configuration.update('serverUrl', server?.url, vscode.ConfigurationTarget.Global);
      },
      secrets: {
        getItem: async (key) => (await context.secrets.get(key)) ?? null,
        setItem: async (key, value) => {
          await context.secrets.store(key, value);
        },
        removeItem: async (key) => {
          await context.secrets.delete(key);
        },
      },
      databaseScript: () => readFile(context.asAbsolutePath('dist/team-server.sql'), 'utf8'),
      returnAddress: `${vscode.env.uriScheme}://${context.extension.id}/auth`,
      scheme: vscode.env.uriScheme,
      openBrowser: async (url) => {
        if (testing) openedInBrowser.push(url);
        else await vscode.env.openExternal(vscode.Uri.parse(url, true));
      },
      copy: async (text) => {
        if (testing) copied.push(text);
        else await vscode.env.clipboard.writeText(text);
      },
    },
  };

  const backend = new Backend(
    store,
    databasePath,
    [new ClaudeCodeAdapter(), new CodexAdapter(), new AntigravityAdapter()],
    host,
  );

  function attach(webview: vscode.Webview, view: View, onDispose: vscode.Event<void>): void {
    webview.options = webviewOptions(context);
    webview.html = renderHtml(webview, context.extensionUri, view);
    views.add(webview);
    const subscription = webview.onDidReceiveMessage(async (message: unknown) => {
      const envelope = EnvelopeSchema.safeParse(message);
      if (!envelope.success) return;
      markReady();
      const { id, request } = envelope.data;
      let reply: Reply;
      try {
        reply = { id, ok: true, result: await backend.handle(request) };
      } catch (error) {
        reply = { id, ok: false, error: describeError(error) };
      }
      if (views.has(webview)) await webview.postMessage(reply);
    });
    onDispose(() => {
      views.delete(webview);
      subscription.dispose();
    });
  }

  const syncInBackground = (): void => {
    if (!readOptions().autoSync || host.folder() === null) return;
    // A failure is shown when the user syncs; repeating it every 30 s would only annoy.
    backend.sync().catch(() => undefined);
  };
  const prune = (): void => {
    try {
      backend.prune();
    } catch (error) {
      void vscode.window.showErrorMessage(`ContextMesh: ${describeError(error)}`);
    }
  };
  const handleUri = async (uri: vscode.Uri): Promise<void> => {
    try {
      if (uri.path === '/auth') {
        const code = new URLSearchParams(uri.query).get('code');
        if (code === null) throw new UserError('Signing in was cancelled or did not work.');
        await backend.team.finishSignIn(code);
        await backend.team.sync();
      } else if (uri.path === '/join') {
        // Without `true`, the separators of the query would be escaped as well.
        await backend.team.join(uri.toString(true));
      }
      await vscode.commands.executeCommand('contextmesh.sidebar.focus');
    } catch (error) {
      if (testing) throw error;
      void vscode.window.showErrorMessage(`ContextMesh: ${describeError(error)}`);
    }
  };
  const whenTeam = (work: () => Promise<void>) => (): void => {
    // Problems of a sync appear in the Team section, and requests are answered with them.
    if (host.folder() !== null && backend.team.configured) work().catch(() => undefined);
  };
  const syncTeam = whenTeam(() => backend.team.sync());
  const timers = [
    setInterval(syncTeam, TEAM_INTERVAL_MS),
    setInterval(
      whenTeam(() => backend.team.answerRequests()),
      REQUEST_INTERVAL_MS,
    ),
    setInterval(syncInBackground, SYNC_INTERVAL_MS),
    setInterval(prune, PRUNE_INTERVAL_MS),
  ];

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('contextmesh.sidebar', {
      resolveWebviewView: (view) => {
        attach(view.webview, { kind: 'sidebar' }, view.onDidDispose);
      },
    }),
    vscode.window.registerUriHandler({ handleUri }),
    vscode.commands.registerCommand('contextmesh.sync', async () => {
      try {
        await backend.sync();
        if (backend.team.configured) await backend.team.sync();
        host.changed();
      } catch (error) {
        void vscode.window.showErrorMessage(`ContextMesh: ${describeError(error)}`);
      }
    }),
    vscode.commands.registerCommand('contextmesh.selectFolder', async () => {
      await backend.handle({ method: 'selectFolder' });
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('contextmesh')) host.changed();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      host.changed();
    }),
    {
      dispose: () => {
        timers.forEach(clearInterval);
        // Let a running sync finish its current batch before the database closes.
        void Promise.all([backend.idle(), backend.team.idle()]).then(() => {
          store.close();
        });
      },
    },
  );

  prune();
  syncInBackground();
  syncTeam();

  return testing
    ? {
        backend,
        webviewReady,
        answerConfirmations: (answer) => {
          forcedAnswer = answer;
        },
        openedInBrowser,
        copied,
        handleUri,
      }
    : undefined;
}

function localFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => canonicalPath(folder.uri.fsPath));
}

function readTeamServer(): TeamServer | null {
  const configuration = vscode.workspace.getConfiguration('contextmesh.team');
  const url = parseServerUrl(configuration.get('serverUrl', ''));
  const key = configuration.get('publishableKey', '').trim();
  return url === null || !isPublicKey(key) ? null : { url, key };
}

function readOptions(): Options {
  const configuration = vscode.workspace.getConfiguration('contextmesh');
  return {
    autoSync: configuration.get('autoSync', true),
    storeToolOutput: configuration.get('storeToolOutput', false),
    retentionDays: configuration.get('retentionDays', 0),
  };
}

/**
 * Copies the MCP server out of the versioned extension directory, so that the path written to
 * assistants' configuration survives extension updates.
 */
function installServer(context: vscode.ExtensionContext): string {
  const source = join(context.extensionPath, 'dist', 'mcp-server.mjs');
  const directory = context.globalStorageUri.fsPath;
  const target = join(directory, 'mcp-server.mjs');
  mkdirSync(directory, { recursive: true });
  let current: Buffer | null = null;
  try {
    current = readFileSync(target);
  } catch {
    // Not installed yet.
  }
  if (!current?.equals(readFileSync(source))) {
    const temporary = `${target}.${process.pid}.tmp`;
    copyFileSync(source, temporary);
    renameSync(temporary, target);
  }
  return target;
}

function webviewOptions(context: vscode.ExtensionContext): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview')],
  };
}

function renderFailure(message: string): string {
  const text = message.replace(/[&<>]/g, (character) => `&#${character.charCodeAt(0)};`);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<title>ContextMesh</title>
</head>
<body><p>${text}</p><p>Resolve this, then reload the window.</p></body>
</html>`;
}

function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri, view: View): string {
  const asset = (name: string): string =>
    webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', name)).toString();
  const nonce = randomBytes(16).toString('base64');
  // No connect-src: even injected markup could not send conversation text anywhere.
  const policy = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'`;
  const id = view.kind === 'conversation' ? view.id.replace(/[^\w-]/g, '') : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<link rel="stylesheet" href="${asset('main.css')}">
<title>ContextMesh</title>
</head>
<body>
<div id="root" data-view="${view.kind}" data-session="${id}"></div>
<script type="module" nonce="${nonce}" src="${asset('main.js')}"></script>
</body>
</html>`;
}
