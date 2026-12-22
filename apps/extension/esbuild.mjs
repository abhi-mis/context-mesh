import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { build } from 'esbuild';

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  logLevel: 'warning',
  metafile: true,
};

const results = await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.cjs',
    format: 'cjs',
    external: ['vscode'],
  }),
  build({
    ...shared,
    entryPoints: ['../mcp-server/dist/main.js'],
    outfile: 'dist/mcp-server.mjs',
    format: 'esm',
    // Bundled CommonJS dependencies may call require for built-in modules.
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  }),
]);
writeNotices(results.flatMap(({ metafile }) => Object.keys(metafile.inputs)));

/** The licenses of bundled packages require their text to be included. */
function writeNotices(inputs) {
  const directories = new Set();
  for (const input of inputs) {
    const file = resolve(input).replaceAll('\\', '/');
    const match = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file);
    if (match) directories.add(match[0]);
  }
  // Vite bundles the webview separately. These are what it contains.
  const webview = createRequire(resolve('../webview/package.json'));
  const reactDom = webview.resolve('react-dom/package.json');
  directories.add(dirname(webview.resolve('react/package.json')));
  directories.add(dirname(reactDom));
  directories.add(dirname(createRequire(reactDom).resolve('scheduler/package.json')));
  directories.add(dirname(webview.resolve('tailwindcss/package.json')));

  const notices = new Map();
  for (const directory of directories) {
    const { name, version, license } = JSON.parse(
      readFileSync(join(directory, 'package.json'), 'utf8'),
    );
    const file = readdirSync(directory).find((entry) => /^licen[cs]e/i.test(entry));
    const text = file && existsSync(join(directory, file)) && readFileSync(join(directory, file));
    if (!license) throw new Error(`${name} does not state a license`);
    notices.set(
      `${name} ${version}`,
      `License: ${license}\n\n${text || '(no license text in the package)'}`,
    );
  }
  const body = [...notices]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([title, text]) => `${'='.repeat(80)}\n${title}\n${text.replaceAll('\r\n', '\n').trim()}\n`,
    );
  writeFileSync(
    'dist/THIRD_PARTY_NOTICES.txt',
    `ContextMesh includes the following third-party software.\n\n${body.join('\n')}`,
  );
}
