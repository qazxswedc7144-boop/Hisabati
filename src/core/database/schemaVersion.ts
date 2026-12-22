/**
 * CHANGELOG
 * - 2.0: Updated BACKUP_SCHEMA_VERSION to 7 (canonical currency-separated totals).\n * - 1.9: Updated DATABASE_SCHEMA_VERSION to 14 (explicit, reversible legacy money representation migration).
 * - 1.8: Updated DATABASE_SCHEMA_VERSION to 13 (durable AI command state machine).
 * - 1.7: Updated DATABASE_SCHEMA_VERSION to 11 (pendingSideEffects table for hardened sync).
 * - 1.6: Updated DATABASE_SCHEMA_VERSION to 9 and BACKUP_SCHEMA_VERSION to 5 (debts table & idempotency).
 * - 1.5: Added MIN_SUPPORTED_* version constants for backward compatibility enforcement.
 */

export const DATABASE_SCHEMA_VERSION: number = 14;
export const BACKUP_SCHEMA_VERSION = 7;
export const FINANCIAL_FORMAT_VERSION = 1;

export const MIN_SUPPORTED_BACKUP_VERSION = 1;
export const MIN_SUPPORTED_DATABASE_VERSION = 1;

export const SCHEMA_COMPATIBILITY = {
  database: DATABASE_SCHEMA_VERSION,
  backup: BACKUP_SCHEMA_VERSION,
  financial: FINANCIAL_FORMAT_VERSION,
  minSupportedBackup: MIN_SUPPORTED_BACKUP_VERSION,
} as const;
