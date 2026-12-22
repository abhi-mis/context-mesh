// Runs in the extension host of a real IDE. See run.mjs.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  realpathSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const vscode = require('vscode');

const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001';

exports.run = async () => {
  const report = { app: vscode.env.appName, vscode: vscode.version, node: process.versions.node };
  try {
    const scenarios = { normal: test, 'newer-database': testFailedStart, team: testTeam };
    await scenarios[process.env.CONTEXTMESH_IDE_SCENARIO](report);
  } catch (error) {
    report.error = error.stack;
    throw error;
  } finally {
    writeFileSync(process.env.CONTEXTMESH_IDE_RESULT, JSON.stringify(report));
  }
};

/** The extension must explain itself instead of leaving an empty view. */
async function testFailedStart(report) {
  const extension = vscode.extensions.getExtension('contextmesh.contextmesh');
  assert.equal(await extension.activate(), undefined);
  assert.ok(extension.isActive);
  await vscode.commands.executeCommand('contextmesh.sidebar.focus');
  report.failedStart = 'handled';
}

/** Ana shares and Ben finds; Ben claims a task and Ana is told. See runTeam in run.mjs. */
async function testTeam(report) {
  const {
    CONTEXTMESH_TEAM_SERVER: url,
    CONTEXTMESH_TEAM_USER: user,
    CONTEXTMESH_TEAM_NAME: name,
    CONTEXTMESH_TEAM_EXCHANGE: exchange,
  } = process.env;
  const say = (topic, text) => {
    writeFileSync(join(exchange, `${topic}.tmp`), text);
    renameSync(join(exchange, `${topic}.tmp`), join(exchange, topic));
  };
  const hear = async (topic) => {
    await until(() => existsSync(join(exchange, topic)), 60_000, `waiting for "${topic}"`);
    return readFileSync(join(exchange, topic), 'utf8');
  };

  const folder = writeTranscript('Why is the cache disabled? Because of EL-343.');
  const extension = vscode.extensions.getExtension('contextmesh.contextmesh');
  const api = await extension.activate();
  const { backend } = api;
  api.answerConfirmations(true);
  report.scheme = vscode.env.uriScheme;

  await backend.handle({ method: 'teamSetServer', url, key: 'sb_publishable_test' });
  await backend.handle({ method: 'teamSignIn' });
  const signIn = new URL(api.openedInBrowser[0]);
  assert.equal(signIn.pathname, '/auth/v1/authorize');
  assert.equal(
    signIn.searchParams.get('redirect_to'),
    `${vscode.env.uriScheme}://contextmesh.contextmesh/auth`,
  );
  const answer = `${vscode.env.uriScheme}://contextmesh.contextmesh/auth?code=${user}`;
  await api.handleUri(vscode.Uri.parse(answer));
  assert.equal((await backend.handle({ method: 'team' })).user?.name, name);
  report.signIn = 'done';

  await backend.handle({ method: 'connect', agentId: 'claude-code' });
  const config = JSON.parse(readFileSync(join(folder, '.mcp.json'), 'utf8'));
  const ask = (tool, args) =>
    deadline(
      callTool(config.mcpServers.contextmesh, tool, args),
      30_000,
      `the MCP server did not answer ${tool}`,
    );
  const claim = () => ask('claim_task', { key: 'EL-343', title: 'Repair the cache' });

  if (name === 'ana') {
    await backend.handle({
      method: 'import',
      sessions: [{ agentId: 'claude-code', nativeSessionId: SESSION }],
    });
    await backend.handle({ method: 'teamCreateWorkspace', name: 'Payments' });
    const [{ id: workspaceId }] = (await backend.handle({ method: 'team' })).workspaces;
    await backend.handle({ method: 'teamLink', workspaceId, projectId: null });
    const [{ session }] = await backend.handle({ method: 'timeline' });
    await backend.handle({ method: 'shareSession', sessionId: session.sessionId, share: true });
    await backend.handle({ method: 'teamInvite', workspaceId, role: 'member' });
    say('invitation', api.copied.at(-1));
    await hear('claimed');
    const refused = await claim();
    assert.match(refused, /ben has been working on it/);
    report.secondClaim = 'refused';
    say('finished', '');
  } else {
    // As if the link had been clicked in the browser.
    const link = (await hear('invitation')).replace(/^[\w-]+:/, `${vscode.env.uriScheme}:`);
    await api.handleUri(vscode.Uri.parse(link));
    const status = await backend.handle({ method: 'team' });
    const [workspace] = status.workspaces;
    assert.equal(workspace?.name, 'Payments', status.problem ?? 'joined, but not listed');
    await backend.handle({
      method: 'teamLink',
      workspaceId: workspace.id,
      projectId: workspace.projects[0].id,
    });
    const found = await ask('search_memory', { query: 'cache disabled' });
    assert.match(found, /"author": "ana"/);
    report.teammateMemory = 'found by the MCP server';
    assert.match(await claim(), /Claimed/);
    report.firstClaim = 'accepted';
    say('claimed', '');
    await hear('finished');
  }
}

/** Writes a synthetic conversation about the open folder, and returns the folder. */
function writeTranscript(text) {
  // Assistants record the real path, even if the IDE was given a link or a Windows short name.
  const folder = realpathSync.native(vscode.workspace.workspaceFolders[0].uri.fsPath);
  const transcripts = join(
    process.env.CLAUDE_CONFIG_DIR,
    'projects',
    folder.replace(/[^a-zA-Z0-9]/g, '-'),
  );
  mkdirSync(transcripts, { recursive: true });
  const record = {
    type: 'user',
    uuid: 'r1',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: folder,
    message: { role: 'user', content: text },
  };
  writeFileSync(join(transcripts, `${SESSION}.jsonl`), `${JSON.stringify(record)}\n`);
  return folder;
}

async function test(report) {
  const folder = writeTranscript('Why is the cache disabled?');

  const extension = vscode.extensions.getExtension('contextmesh.contextmesh');
  const { backend, webviewReady, answerConfirmations } = await extension.activate();
  answerConfirmations(true);

  await vscode.commands.executeCommand('contextmesh.sidebar.focus');
  await deadline(webviewReady, 20_000, 'the webview did not render');
  report.webview = 'rendered';

  const outcome = await backend.handle({
    method: 'import',
    sessions: [{ agentId: 'claude-code', nativeSessionId: SESSION }],
  });
  assert.deepEqual(outcome, { imported: 1, messages: 1, redactions: 0, errors: [] });
  report.imported = outcome.imported;

  for (const agentId of ['claude-code', 'codex', 'antigravity']) {
    await backend.handle({ method: 'connect', agentId });
  }
  const { agents } = await backend.handle({ method: 'overview' });
  assert.deepEqual(
    agents.map((agent) => agent.connection),
    ['connected', 'connected', 'connected'],
  );

  // Start the server exactly as an assistant would, from the file we wrote.
  const config = JSON.parse(readFileSync(join(folder, '.mcp.json'), 'utf8'));
  const text = await deadline(
    callTool(config.mcpServers.contextmesh, 'get_recent_sessions'),
    20_000,
    'the MCP server did not answer',
  );
  assert.match(text, /Why is the cache disabled\?/);
  report.mcpServer = 'answered';

  await backend.handle({ method: 'openConversation', sessionId: 'x', title: 'Conversation' });
  const labels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((tab) => tab.label));
  await until(() => labels().includes('Conversation'), 10_000, 'the conversation tab did not open');
  report.conversation = 'opened';
}

function callTool({ command, args, env }, name, input = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env } });
    const send = (message) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    let buffer = '';
    child.on('error', reject);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.id === 1) {
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/call', params: { name, arguments: input } });
        } else if (message.id === 2) {
          child.kill();
          resolve(message.result.content[0].text);
        }
      }
    });
    const clientInfo = { name: 'ide-test', version: '1' };
    const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo };
    send({ id: 1, method: 'initialize', params });
  });
}

async function until(condition, ms, message) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((done) => setTimeout(done, 50));
  }
}

function deadline(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
