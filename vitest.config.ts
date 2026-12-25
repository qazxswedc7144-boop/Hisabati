import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(process.cwd(), './src'),
    },
  },
  test: {
    environment: 'node',
    setupFiles: ['fake-indexeddb/auto'],
    include: [
      'src/core/tests/acceptance_debts.test.ts',
      'src/core/tests/ai/aiFinancialHardening.test.ts',
      'src/core/tests/backup_compat.test.ts',
      'src/core/tests/idempotency_race.test.ts',
      'src/core/tests/priority_acceptance.test.ts',
      'src/core/tests/syncHardening.test.ts',
      'src/core/tests/syncHardeningP2.test.ts',
      'src/core/tests/syncHardeningPart2.test.ts',
      'src/core/tests/invoiceCalculator.test.ts',
      'src/core/tests/doubleEntryIdempotencyGuard.test.ts',
      'src/core/tests/doubleEntryAtomicity.test.ts',
      'src/core/tests/dexieMigrations.test.ts',
      'src/core/tests/syncCrashRecovery.test.ts',
      'src/core/tests/pendingSideEffectsWorker.test.ts',
    ],
  },
});
