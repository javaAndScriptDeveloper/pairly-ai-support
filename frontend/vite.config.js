import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Bind on all interfaces and accept tunnelled Host headers, otherwise the
    // dev server answers an ngrok request with "Blocked request".
    host: true,
    allowedHosts: ['.ngrok-free.app', '.ngrok.io', '.ngrok.app', 'localhost'],
    proxy: { '/api': 'http://localhost:8787' },
  },
});
