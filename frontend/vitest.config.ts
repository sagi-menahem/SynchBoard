import react from '@vitejs/plugin-react';
import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

// Test config is deliberately separate from vite.config.ts: the production build
// runs source through the React Compiler Babel plugin, which is pure overhead in
// tests and slows every run down for no behavioural difference.
export default defineConfig({
  plugins: [react(), tsconfigPaths()],
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    css: false,
    // Bound local Windows forks (28 threads here; the default spawns ~27) so
    // suites in parallel sessions cannot starve the machine. Linux CI keeps the
    // runner default.
    maxWorkers: process.platform === 'win32' ? 8 : undefined,
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.{test,spec}.{ts,tsx}', 'src/test/**', 'src/**/*.d.ts'],
    },
  },
});
