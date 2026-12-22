import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const packagesDir = fileURLToPath(new URL('./packages', import.meta.url)).replaceAll('\\', '/');
// Unit tests run against source, so they never depend on a stale build.
const alias = [
  {
    find: '@contextmesh/webview/protocol',
    replacement: packagesDir.replace(/packages$/, 'apps/webview/src/protocol.ts'),
  },
  { find: /^@contextmesh\/(.+)$/, replacement: `${packagesDir}/$1/src/index.ts` },
];

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: { name: 'unit', include: ['{packages,apps}/*/test/**/*.test.ts'] },
      },
      {
        // Spawns the built CLI (`pnpm build` first).
        test: { name: 'e2e', include: ['tests/e2e/**/*.test.ts'], testTimeout: 60_000 },
      },
    ],
  },
});
