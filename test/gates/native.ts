/** Opt-in Windows checks. Real models/devices; no VS Code or model mocks. */
import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { WhisperRunner, WhisperConfig, WhisperRuntime } from '../../src/stt/whisperRunner';
import { InprocessEngine } from '../../src/stt/inprocessEngine';
import { HelperRecorder } from '../../src/audio/helperRecorder';
import { LoopbackRecorder, loadVoiceflowAudio } from '../../src/audio/loopbackRecorder';
import { SileroVad } from '../../src/audio/sileroVad';
import { Session } from '../../src/session';
import { SessionPreflight, runCancellableStartup } from '../../src/translation/sessionPreflight';

const root = resolve(__dirname, '../..');
const output = resolve(root, 'test-results/gates');
const audio = resolve(root, 'test/fixtures/audio/speech-en-tts.wav');
const logs: string[] = [];
const results: Array<{ name: string; status: string; detail: string; ms: number }> = [];
const children: ChildProcess[] = [];
const unhandled: unknown[] = [];
process.on('unhandledRejection', (error) => unhandled.push(error));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (line: string) => logs.push(`${new Date().toISOString()} ${line}`);
async function until(predicate: () => boolean, timeout = 10000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    assert(Date.now() - start < timeout, 'condition timed out');
    await sleep(10);
  }
}
async function check(name: string, fn: () => Promise<string>): Promise<void> {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', detail, ms: Date.now() - start });
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error), ms: Date.now() - start });
  }
  console.log(JSON.stringify(results.at(-1)));
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, 'native.json'), JSON.stringify({ results, logs }, null, 2));
}
function config(mode: 'server' | 'inprocess'): WhisperConfig {
  return {
    binaryDir: resolve(root, 'bin'), modelPath: resolve(root, 'offline-model/ggml-small.bin'),
    language: 'en', initialPrompt: '', mode, idleUnloadMinutes: 0, log,
    inprocess: { localModelPath: resolve(root, 'offline-model/onnx'), modelId: 'onnx-community/whisper-small', maxResidentMinutes: 0 },
  };
}
const runtime: WhisperRuntime = {
  spawn: ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  }) as typeof spawn,
  fetch: (...args) => fetch(...args),
  openWavAsBlob: (path) => openAsBlob(path),
};

async function startupCancellation(mode: 'server' | 'inprocess', preparing: boolean): Promise<string> {
  const cfg = config(mode);
  let loading = false;
  cfg.onColdStart = (value) => { loading = value; };
  const engine = mode === 'server' ? new WhisperRunner(cfg, runtime) : new InprocessEngine(cfg);
  const session = new Session();
  const preflight = new SessionPreflight(session);
  let captures = 0;
  try {
    const start = () => runCancellableStartup(preflight, () => engine.prepare(), async () => {
      captures++;
      const recorder = new HelperRecorder(resolve(root, 'bin/voiceflow-mic.exe'), log);
      await recorder.start({ onChunk() {}, onSpeechStart() {}, onError: (e) => log(String(e)) });
      return recorder;
    }, (recorder) => recorder.dispose(), { commitImmediately: !preparing });
    const pending = start();
    await until(() => loading);
    assert.equal(session.state, preparing ? 'preparing' : 'recording');
    const t0 = Date.now();
    assert.equal(preflight.cancel(), true);
    assert.equal(session.state, 'idle');
    assert.deepEqual(await pending, { started: false, reason: 'cancelled' });
    const cancelMs = Date.now() - t0;
    assert(cancelMs < 1000);
    await preflight.settled();
    assert.equal(captures, 0, 'late startup must not acquire microphone');
    const next = await start();
    assert(next.started);
    assert.equal(session.state, 'recording');
    await next.value.stop();
    next.value.dispose();
    const transcript = await engine.transcribe(audio);
    assert(transcript.text.length > 10, 'recovery must actually transcribe speech');
    return `cancel=${cancelMs}ms, idle immediately, no late capture; next capture and real transcription succeeded: ${transcript.text}`;
  } finally {
    await engine.dispose();
    await until(() => children.every((p) => p.exitCode !== null || p.signalCode !== null));
  }
}

async function main(): Promise<void> {
  await check('LC-16a / LC-17: real server cold startup cancellation + recovery (session API)', () => startupCancellation('server', false));
  await check('LC-16c: real server preparing cancellation + recovery (session API)', () => startupCancellation('server', true));
  await check('LC-16b: real ONNX cold startup cancellation + recovery (session API)', () => startupCancellation('inprocess', false));
  for (const mode of ['server', 'inprocess'] as const) {
    await check(`${mode === 'server' ? 'LC-06' : 'LC-10'}: real ${mode} transcription abort + recovery`, async () => {
      const engine = mode === 'server' ? new WhisperRunner(config(mode), runtime) : new InprocessEngine(config(mode));
      try {
        await engine.prepare();
        const controller = new AbortController();
        let settled = false;
        const pending = engine.transcribe(audio, { signal: controller.signal }).then(
          (value) => { settled = true; return { value, error: undefined }; },
          (error: unknown) => { settled = true; return { value: undefined, error }; },
        );
        await sleep(100);
        assert.equal(settled, false, 'must cancel an outstanding transcription');
        const t0 = Date.now();
        controller.abort();
        const result = await pending;
        assert.equal((result.error as { kind?: string })?.kind, 'cancelled');
        const cancelMs = Date.now() - t0;
        assert(cancelMs < 1000, `cancel took ${cancelMs}ms`);
        assert.equal(result.value, undefined);
        const next = await engine.transcribe(audio);
        assert(next.text.length > 10);
        return `in-flight result discarded in ${cancelMs}ms; next transcription succeeded: ${next.text}`;
      } finally { await engine.dispose(); }
    });
  }
  await check('LC-01 / LC-04: actual server PIDs exit after disposal, cold and warm', async () => {
    for (const warm of [false, true]) {
      const runner = new WhisperRunner(config('server'), runtime);
      const offset = children.length;
      const preparing = runner.prepare().then(() => 'ready', () => 'rejected');
      try {
        await until(() => children.length > offset);
        if (warm) assert.equal(await preparing, 'ready');
      } finally { await runner.dispose(); }
      await preparing;
      await until(() => children.slice(offset).every((p) => p.exitCode !== null || p.signalCode !== null));
    }
    return `all spawned server PIDs exited: ${children.map((p) => p.pid).join(', ')}; this is disposal, not Window Reload`;
  });
  await check('SYS-01 / SYS-06: real WASAPI loopback + Silero captures playback and stops', async () => {
    let frames = 0;
    let speechFrames = 0;
    const errors: string[] = [];
    const recorder = new LoopbackRecorder(log, loadVoiceflowAudio(resolve(root, 'bin/voiceflow-audio.node')),
      () => SileroVad.create(resolve(root, 'media/vad/silero_vad_v5.onnx')));
    try {
      await recorder.start({ onChunk: (chunk) => { frames++; if (chunk.isSpeech) speechFrames++; }, onSpeechStart() {}, onError: (e) => errors.push(String(e)) });
      const playback = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '& { param($wav) $player = New-Object System.Media.SoundPlayer $wav; $player.PlaySync(); $player.Dispose() }', audio], { windowsHide: true, stdio: 'ignore' });
      await new Promise<void>((resolve, reject) => {
        playback.once('error', reject);
        playback.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`playback exit ${code}`)));
      });
      await recorder.stop();
      const stoppedFrames = frames;
      await sleep(250);
      assert.equal(frames, stoppedFrames);
      assert.deepEqual(errors, []);
      assert(frames > 100);
      assert(speechFrames > 10, 'real loopback must detect speech from fixture playback');
      return `${frames} frames, ${speechFrames} speech frames; stop produced no late frames; no recorder error`;
    } finally { recorder.dispose(); }
  });
  await check('No unhandled rejections / no surviving test server children', async () => {
    await sleep(250);
    assert.deepEqual(unhandled, []);
    await until(() => children.every((p) => p.exitCode !== null || p.signalCode !== null));
    return 'zero unhandledRejection events; all owned server children exited';
  });
  process.exitCode = results.some((r) => r.status === 'FAIL') ? 1 : 0;
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
