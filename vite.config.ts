import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': { target: 'http://127.0.0.1:4317', ws: true } } },
  build: { rollupOptions: { output: { manualChunks: id => {
    if (id.includes('/node_modules/echarts/') || id.includes('/node_modules/zrender/')) return 'charts';
  } } } },
});
