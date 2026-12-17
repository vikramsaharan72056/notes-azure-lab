import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server forwards API calls to the Node API, so the browser sees one origin (no CORS needed).
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:4100', '/dev': 'http://127.0.0.1:4100' } },
});
