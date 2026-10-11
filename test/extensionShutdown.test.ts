import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { SessionPreflight } from '../src/translation/sessionPreflight';
import { TranslationSessionUsageAccounting, type TranslationUsageStore } from '../src/translation/usage';
import { TRANSLATION_USAGE_STATE_KEY } from '../src/translation/usage';
import { activate, deactivate } from '../src/extension';

const captured = vi.hoisted(() => ({
  store: undefined as TranslationUsageStore | undefined,
  preflight: undefined as SessionPreflight | undefined,
  log: undefined as ((line: string) => void) | undefined,
}));

vi.mock('../src/translation/usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/translation/usage')>();
  return {
    ...actual,
    TranslationUsageStore: class extends actual.TranslationUsageStore {
      constructor(...args: ConstructorParameters<typeof actual.TranslationUsageStore>) {
        super(...args);
        captured.store = this;
      }
    },
  };
});

vi.mock('../src/translation/sessionPreflight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/translation/sessionPreflight')>();
  return {
    ...actual,
    SessionPreflight: class extends actual.SessionPreflight {
      constructor(...args: ConstructorParameters<typeof actual.SessionPreflight>) {
        super(...args);
        captured.preflight = this;
      }
    },
  };
});

vi.mock('../src/audio/recordingController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/audio/recordingController')>();
  return { ...actual, cleanTmpWavs: async () => {} };
});

vi.mock('../src/stt/modelManager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stt/modelManager')>();
  return {
    ...actual,
    ModelManager: class extends actual.ModelManager {
      constructor(...args: ConstructorParameters<typeof actual.ModelManager>) {
        super(...args);
        captured.log = args[1];
      }
    },
  };
});

function createHost(storage?: string) {
  const root = join(process.cwd(), 'test-results', 'extension-shutdown');
  mkdirSync(root, { recursive: true });
  const storageDir = storage ?? mkdtempSync(join(root, 'host-'));
  const lines: string[] = [];
  let outputDisposed = false;
  let subscriptionsDisposed = false;
  let persisted: unknown;
  let rejectedWrites = 0;
  const output = {
    appendLine: (line: string) => {
      if (outputDisposed) throw new Error('OutputChannel closed');
      lines.push(line);
    },
    show: () => {},
    dispose: () => { outputDisposed = true; },
  };
  Object.assign(vscode.window, {
    createOutputChannel: () => output,
    createStatusBarItem: () => ({ show: () => {}, dispose: () => {} }),
  });
  Object.assign(vscode, { StatusBarAlignment: { Right: 2 } });
  Object.assign(vscode.Uri, {
    joinPath: (uri: { fsPath: string }, ...parts: string[]) => ({ fsPath: join(uri.fsPath, ...parts) }),
  });
  Object.assign(vscode.workspace, {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
  });
  Object.assign(vscode.commands, { registerCommand: () => ({ dispose: () => {} }) });
  const context = {
    globalStorageUri: { fsPath: storageDir },
    extensionUri: { fsPath: storageDir },
    globalState: {
      get: <T>(key: string) => (key === TRANSLATION_USAGE_STATE_KEY ? persisted : 'dismissed') as T,
      update: async (_key: string, value: unknown) => {
        if (subscriptionsDisposed) {
          rejectedWrites++;
          throw new Error('Canceled');
        }
        persisted = value;
      },
    },
    subscriptions: [{ dispose: () => { subscriptionsDisposed = true; } }],
  } as unknown as vscode.ExtensionContext;
  return {
    context, storageDir, lines, output,
    disposeSubscriptions: () => context.subscriptions.forEach((subscription) => subscription.dispose()),
    outputDisposed: () => outputDisposed,
    rejectedWrites: () => rejectedWrites,
    persisted: () => persisted,
  };
}

function pendingUsage(host: ReturnType<typeof createHost>) {
  const accounting = new TranslationSessionUsageAccounting(captured.store!, host.output.appendLine);
  accounting.translationStarted();
  accounting.finalize();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const work = captured.preflight!.run(async () => {
    await pending;
    accounting.translationUsage({ inputTokens: 17, outputTokens: 6, estimate: false });
    accounting.translationSettled();
  });
  return { release, work };
}

describe('extension reload shutdown', () => {
  it('contains a late resource callback log after shutdown disposes OutputChannel', async () => {
    const host = createHost();
    activate(host.context);
    const lateLog = captured.log!;
    const shutdown = deactivate();
    host.disposeSubscriptions();
    await shutdown;
    expect(host.outputDisposed()).toBe(true);
    expect(() => lateLog('[whisper] server exited (code 0)')).not.toThrow();
  });

  it('preserves OutputChannel append errors during normal runtime', async () => {
    const host = createHost();
    activate(host.context);
    host.output.dispose();
    expect(() => captured.log!('runtime log')).toThrow('OutputChannel closed');
    await deactivate();
    host.disposeSubscriptions();
  });

  it('keeps OutputChannel open after immediate subscription disposal until pending work settles', async () => {
    const host = createHost();
    activate(host.context);
    const pending = pendingUsage(host);
    await captured.store!.flushed();
    const shutdown = deactivate();
    host.disposeSubscriptions();
    try {
      expect(host.outputDisposed()).toBe(false);
    } finally {
      pending.release();
      await pending.work;
      await shutdown;
    }
    expect(host.lines).toContainEqual(expect.stringContaining('in=17 out=6'));
    expect(host.outputDisposed()).toBe(true);
  });

  it('checkpoints late usage despite canceled Memento writes and restores it on activation', async () => {
    const host = createHost();
    activate(host.context);
    const pending = pendingUsage(host);
    await captured.store!.flushed();
    const shutdown = deactivate();
    host.disposeSubscriptions();
    pending.release();
    await pending.work;
    await shutdown;
    expect(host.rejectedWrites()).toBeGreaterThan(0);
    expect(host.persisted()).toMatchObject({ translationCalls: { calls: 1, inputTokens: 0 } });
    const checkpointPath = join(host.storageDir, 'translation-usage-recovery.json');
    expect(existsSync(checkpointPath)).toBe(true);
    const checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    expect(checkpoint.translationCalls).toEqual({ calls: 1, inputTokens: 17, outputTokens: 6, estimatedCalls: 0 });
    const reloaded = createHost(host.storageDir);
    activate(reloaded.context);
    try {
      expect(captured.store!.snapshot()).toEqual(checkpoint);
      await captured.store!.flushed();
      expect(reloaded.persisted()).toEqual(checkpoint);
    } finally {
      await deactivate();
      reloaded.disposeSubscriptions();
    }
  });

  it('logs checkpoint failure generically before disposing OutputChannel and resolves shutdown', async () => {
    const host = createHost();
    const blocked = join(host.storageDir, 'file-instead-of-storage');
    writeFileSync(blocked, 'private');
    Object.assign(host.context, { globalStorageUri: { fsPath: blocked } });
    activate(host.context);
    const shutdown = deactivate();
    host.disposeSubscriptions();
    await expect(shutdown).resolves.toBeUndefined();
    expect(host.lines).toContainEqual(expect.stringMatching(/usage checkpoint.*failed/i));
    expect(host.lines.join('\n')).not.toMatch(/private|file-instead-of-storage/);
    expect(host.outputDisposed()).toBe(true);
  });
});
