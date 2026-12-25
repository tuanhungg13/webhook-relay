import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: [
      'src/**/*.spec.ts',
      'test/contract/**/*.spec.ts',
      'test/architecture/**/*.spec.ts',
      'tools/**/*.spec.ts',
    ],
  },
});
