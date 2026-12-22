/**
 * Runs suite.cjs inside real, installed IDEs with throwaway profiles and synthetic data.
 * Usage: node tests/ide/run.mjs [path to IDE executable ...]
 * CONTEXTMESH_IDE_ONLY=normal|team|newer-database runs one scenario.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FakeSupabase } from '../support/fake-supabase.ts';

const root = resolve(import.meta.dirname, '../..');
const programs = join(process.env.LOCALAPPDATA ?? '', 'Programs');
const defaults = [
  join(programs, 'Microsoft VS Code', 'Code.exe'),
  join(programs, 'Antigravity IDE', 'Antigravity IDE.exe'),
  '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  '/usr/share/code/code',
];
const requested = process.argv.slice(2);
const executables = (requested.length > 0 ? requested : defaults).filter((path) =>
  existsSync(path),
);
if (executables.length === 0) {
  console.error('No IDE found. Pass the path of its executable.');
  process.exit(1);
}

// One scenario at a time: more IDEs at once make each other time out on a busy computer.
const runAll = (scenario) => Promise.all(executables.map((path) => run(path, scenario)));
const only = process.env.CONTEXTMESH_IDE_ONLY;
const results = [];
for (const scenario of only ? [only] : ['normal', 'team', 'newer-database']) {
  results.push(await (scenario === 'team' ? runTeam() : runAll(scenario)));
}
process.exitCode = results.flat().every(Boolean) ? 0 : 1;

/** Two IDEs as two developers, each with their own database, sharing one team server. */
async function runTeam() {
  const database = await FakeSupabase.start();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const reply = await database.fetch(`http://127.0.0.1${request.url}`, {
      method: request.method,
      headers: { authorization: request.headers.authorization ?? '' },
      ...(chunks.length > 0 && { body: Buffer.concat(chunks) }),
    });
    response.writeHead(reply.status, { 'content-type': 'application/json' });
    response.end(await reply.text());
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const exchange = mkdtempSync(join(tmpdir(), 'cm-ide-'));
  const [first, second = first] = executables;
  const startAs = async (executable, name) =>
    run(executable, 'team', {
      CONTEXTMESH_TEAM_SERVER: `http://127.0.0.1:${server.address().port}`,
      CONTEXTMESH_TEAM_USER: await database.addUser(name),
      CONTEXTMESH_TEAM_NAME: name,
      CONTEXTMESH_TEAM_EXCHANGE: exchange,
    });
  const passed = await Promise.all([startAs(first, 'ana'), startAs(second, 'ben')]);
  server.close();
  removeProfile(exchange);
  await database.close();
  return passed;
}

/** Profiles take some 25 MB each. Helper processes can hold files briefly after the IDE exits. */
function removeProfile(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    console.log(`  could not remove ${dir} (${error.code})`);
  }
}

async function run(executable, scenario, extraEnv = {}) {
  // Short path: IDEs create sockets in the profile, whose length is limited on macOS and Linux.
  const dir = mkdtempSync(join(tmpdir(), 'cm-ide-'));
  const workspace = join(dir, 'app');
  mkdirSync(workspace);
  const output = join(dir, 'result.json');
  if (scenario === 'newer-database') {
    mkdirSync(join(dir, 'home'));
    const database = new DatabaseSync(join(dir, 'home', 'contextmesh.db'));
    database.exec('PRAGMA user_version = 999');
    database.close();
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(VSCODE_|ELECTRON_|CLAUDE)/.test(key)),
  );
  const child = spawn(
    executable,
    [
      workspace,
      `--extensionDevelopmentPath=${join(root, 'apps', 'extension')}`,
      `--extensionTestsPath=${join(root, 'tests', 'ide', 'suite.cjs')}`,
      `--user-data-dir=${join(dir, 'data')}`,
      `--extensions-dir=${join(dir, 'extensions')}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--disable-updates',
      '--disable-gpu',
      '--skip-welcome',
      '--skip-release-notes',
    ],
    {
      env: {
        ...env,
        CLAUDE_CONFIG_DIR: join(dir, 'claude'),
        CODEX_HOME: join(dir, 'codex'),
        CONTEXTMESH_HOME: join(dir, 'home'),
        CONTEXTMESH_IDE_RESULT: output,
        CONTEXTMESH_IDE_SCENARIO: scenario,
        ...extraEnv,
      },
      stdio: 'ignore',
    },
  );
  const timer = setTimeout(() => child.kill(), 180_000);
  const code = await new Promise((done) => child.on('exit', done));
  clearTimeout(timer);
  const report = existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : null;
  const passed = code === 0 && report?.error === undefined && report !== null;
  console.log(`${passed ? 'PASS' : 'FAIL'} ${basename(executable)}, ${scenario} (exit ${code})`);
  console.log(report ?? '  no result');
  if (passed) removeProfile(dir);
  else console.log(`  profile and logs: ${dir}`);
  return passed;
}
