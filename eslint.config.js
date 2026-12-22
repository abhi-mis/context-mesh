import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const NETWORK_MODULES = ['http', 'https', 'http2', 'net', 'tls', 'dgram'].flatMap((name) => [
  name,
  `node:${name}`,
]);

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.cjs'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'process',
          'console',
          'URL',
          'setTimeout',
          'clearTimeout',
          'require',
          'exports',
          'Buffer',
          'fetch',
          'URLSearchParams',
        ].map((name) => [name, 'readonly']),
      ),
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.check.json', './apps/webview/tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Conversation data can leave the machine only through packages/collaboration, and only the
      // extension may use that. In particular, the MCP server and CLI stay offline.
      'no-restricted-imports': [
        'error',
        {
          paths: [...NETWORK_MODULES, '@contextmesh/collaboration'],
          patterns: ['@supabase/*', '**/collaboration/**'],
        },
      ],
      'no-restricted-globals': ['error', 'fetch', 'WebSocket', 'EventSource'],
    },
  },
  {
    files: ['packages/collaboration/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { paths: NETWORK_MODULES }] },
  },
  {
    files: ['apps/extension/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: NETWORK_MODULES, patterns: ['@supabase/*'] }],
    },
  },
);
