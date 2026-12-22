import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Fixed file names: the extension refers to them when it builds the page.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../extension/dist/webview',
    emptyOutDir: true,
    modulePreload: false,
    rolldownOptions: {
      input: 'src/main.tsx',
      output: { entryFileNames: 'main.js', assetFileNames: 'main[extname]' },
    },
  },
});
