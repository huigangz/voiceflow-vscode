import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeTranslationUsage, type TranslationUsageTotals } from './usage';

const CHECKPOINT_FILE = 'translation-usage-recovery.json';

export function readUsageCheckpoint(storageDir: string, log: (line: string) => void): unknown {
  try {
    return JSON.parse(readFileSync(join(storageDir, CHECKPOINT_FILE), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log('[metrics] usage checkpoint unavailable; using stored totals.');
    }
    return undefined;
  }
}

export function writeUsageCheckpoint(storageDir: string, totals: TranslationUsageTotals): void {
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(join(storageDir, CHECKPOINT_FILE), JSON.stringify(normalizeTranslationUsage(totals)), 'utf8');
}
