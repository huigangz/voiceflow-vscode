import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TranslationUsageStore, type TranslationUsageTotals } from '../src/translation/usage';
import { readUsageCheckpoint, writeUsageCheckpoint } from '../src/translation/usageRecovery';

function storageDirectory(): string {
  const root = join(process.cwd(), 'test-results', 'translation-usage-recovery');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'checkpoint-'));
}

describe('translation usage shutdown checkpoint', () => {
  it('silently returns undefined when no checkpoint exists', () => {
    const log = vi.fn();
    expect(readUsageCheckpoint(storageDirectory(), log)).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it('writes normalized numeric counters only and creates the storage directory synchronously', () => {
    const storage = join(storageDirectory(), 'new-storage');
    const totals = {
      transcript: 'private transcript',
      translationCalls: {
        calls: 2.9, inputTokens: -5, outputTokens: 7.8, estimatedCalls: 99,
        prompt: 'private prompt',
      },
      authorizationCalls: { calls: 1, inputTokens: 3, outputTokens: Infinity, estimatedCalls: 0 },
    } as unknown as TranslationUsageTotals;
    writeUsageCheckpoint(storage, totals);
    const saved = readFileSync(join(storage, 'translation-usage-recovery.json'), 'utf8');
    const expected = {
      translationCalls: { calls: 2, inputTokens: 0, outputTokens: 7, estimatedCalls: 2 },
      authorizationCalls: { calls: 1, inputTokens: 3, outputTokens: 0, estimatedCalls: 0 },
    };
    expect(JSON.parse(saved)).toEqual(expected);
    expect(saved).not.toContain('private');
    expect(readUsageCheckpoint(storage, vi.fn())).toEqual(expected);
  });

  it('logs a generic fallback for corrupt checkpoint JSON', () => {
    const storage = storageDirectory();
    writeFileSync(join(storage, 'translation-usage-recovery.json'), 'private corrupt content');
    const log = vi.fn();
    expect(readUsageCheckpoint(storage, log)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toMatch(/usage.*checkpoint/i);
    expect(log.mock.calls[0]![0]).not.toMatch(/private|SyntaxError|checkpoint-/);
  });

  it('logs a generic fallback when the checkpoint cannot be read', () => {
    const storage = storageDirectory();
    mkdirSync(join(storage, 'translation-usage-recovery.json'));
    const log = vi.fn();
    expect(readUsageCheckpoint(storage, log)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toMatch(/usage.*checkpoint/i);
    expect(log.mock.calls[0]![0]).not.toContain(storage);
  });

  it('propagates checkpoint write failures to the shutdown caller', () => {
    const blocked = join(storageDirectory(), 'file-instead-of-directory');
    writeFileSync(blocked, 'blocked');
    const totals = new TranslationUsageStore({ get: () => undefined, update: async () => {} }).snapshot();
    expect(() => writeUsageCheckpoint(blocked, totals)).toThrow();
  });

  it('recovers late usage after a disposed Memento rejects the shutdown write', async () => {
    const storage = storageDirectory();
    let persisted: unknown;
    let disposed = false;
    const state = {
      get: <T>() => persisted as T,
      update: async (_key: string, value: unknown) => {
        if (disposed) throw new Error('Canceled');
        persisted = value;
      },
    };
    const store = new TranslationUsageStore(state);
    store.recordRequest('translationCalls');
    await store.flushed();
    disposed = true;
    store.addUsage('translationCalls', { inputTokens: 13, outputTokens: 5, estimate: false });
    await store.flushed();
    expect(persisted).toMatchObject({ translationCalls: { inputTokens: 0, outputTokens: 0 } });
    writeUsageCheckpoint(storage, store.snapshot());
    disposed = false;
    const reloaded = new TranslationUsageStore(state, readUsageCheckpoint(storage, vi.fn()));
    expect(reloaded.snapshot().translationCalls).toEqual({
      calls: 1, inputTokens: 13, outputTokens: 5, estimatedCalls: 0,
    });
    await reloaded.flushed();
    expect(persisted).toEqual(reloaded.snapshot());
  });
});
