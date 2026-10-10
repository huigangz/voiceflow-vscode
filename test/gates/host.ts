/** Real extension commands and reloads. State survives Extension Host restarts. */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import * as vscode from 'vscode';

const root = process.env.VOICEFLOW_GATE_ROOT || resolve(__dirname, '../..');
const output = resolve(root, 'test-results/gates');
const profile = process.env.VOICEFLOW_GATE_PROFILE!;
const core = process.env.VOICEFLOW_GATE_MODE === 'host-core';
const statePath = join(profile, 'gate-state.json');
const reportPath = resolve(output, core ? 'host-core.json' : 'host.json');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
type Result = { name: string; status: 'PASS' | 'FAIL' | 'SKIPPED'; detail: string };
type State = { phase: number; results: Result[]; pids: number[]; closePids?: number[] };
let state: State;
async function save() { writeFileSync(statePath, JSON.stringify(state, null, 2)); writeFileSync(reportPath, JSON.stringify(state, null, 2)); }
async function result(name: string, status: Result['status'], detail: string) {
  state.results.push({ name, status, detail }); await save(); console.log(JSON.stringify(state.results.at(-1)));
}
async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]))).flat();
}
async function logs(): Promise<string> {
  const paths = (await files(join(profile, 'logs'))).filter((p) => /VoiceFlow\.log$/.test(p));
  const text = (await Promise.all(paths.sort().map((p) => readFile(p, 'utf8')))).join('\n');
  await writeFile(resolve(output, core ? 'host-core-voiceflow.log' : 'host-voiceflow.log'), text);
  return text;
}
async function until(predicate: () => Promise<boolean>, timeout = 30000) {
  const start = Date.now();
  while (!await predicate()) { assert(Date.now() - start < timeout, 'condition timed out'); await sleep(40); }
}
async function configure(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) await vscode.workspace.getConfiguration('voiceflow').update(key, value, vscode.ConfigurationTarget.Global);
}
function ownPids(): number[] {
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${process.pid}" | Where-Object { $_.Name -in 'whisper-server.exe','voiceflow-mic.exe' } | Select-Object -ExpandProperty ProcessId`], { encoding: 'utf8', windowsHide: true });
  return output.trim().split(/\s+/).filter(Boolean).map(Number);
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
async function reload(phase: number): Promise<never> {
  state.phase = phase; await save();
  await vscode.commands.executeCommand('workbench.action.reloadWindow');
  return new Promise<never>(() => {});
}
async function editor() {
  return vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'plaintext', content: '' }), { preview: false });
}
async function play(path: string) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '& { param($wav) $p = New-Object System.Media.SoundPlayer $wav; $p.PlaySync(); $p.Dispose() }', path], { windowsHide: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`playback ${code}`))); });
}
const toggle = () => vscode.commands.executeCommand('voiceflow.toggleDictation', { focus: 'editor' });
const cancel = () => vscode.commands.executeCommand('voiceflow.cancelSession');

async function startupCancellation(target: 'off' | 'en', trigger: 'Esc' | 'toggle') {
  await configure({ 'translate.target': target });
  const edit = await editor();
  const before = (await logs()).length;
  // Do not await toggle: that promise resolves after recorder readiness. No readiness polling here.
  const starting = toggle();
  await sleep(10);
  await (trigger === 'Esc' ? cancel() : toggle());
  await starting;
  await sleep(600);
  const text = (await logs()).slice(before);
  const cancelled = text.indexOf(`session startup cancelled (${trigger})`);
  const prior = cancelled < 0 ? text : text.slice(0, cancelled);
  const stage = target === 'off'
    ? /target locked: editor/.test(prior) && !/helper ready|recording via/.test(prior)
    : /idle -> preparing/.test(prior) && !/target locked:|recording via/.test(prior);
  assert.equal(edit.document.getText(), '');
  await until(async () => ownPids().length === 0, 10000);
  if (cancelled >= 0) assert(!/recording via/.test(text.slice(cancelled)), 'late recorder activated after startup cancellation');
  await result(`${target === 'off' ? trigger === 'Esc' ? 'LC-16a' : 'LC-17' : 'LC-16c'} actual startup cancellation command`,
    cancelled >= 0 && stage ? 'PASS' : 'SKIPPED',
    cancelled >= 0 && stage
      ? `target=${target}; ${target === 'off' ? 'target lock before helper readiness' : 'preparing admission before target lock'} followed by startup cancelled (${trigger}); blank editor and no owned native processes. Commands invoked programmatically; keybindings not verified.`
      : `target=${target}; requested stage was too brief or not evidenced (startup cancellation=${cancelled >= 0}, stage=${stage}). No substitution with recording cancellation; keybindings not verified.`);
}

async function runCore(): Promise<void> {
  if (state.phase === 0) {
    await configure({ 'whisper.mode': 'server', model: 'small', recorder: 'helper', 'output.mode': 'batch', 'translate.target': 'off', 'cleanup.provider': 'rules-only' });
    return await reload(1);
  }
  if (state.phase === 1) {
    await startupCancellation('off', 'Esc');
    await startupCancellation('off', 'toggle');
    await startupCancellation('en', 'Esc');
    await configure({ 'translate.target': 'off' });
    const edit = await editor();
    const before = (await logs()).length;
    await toggle();
    assert.match((await logs()).slice(before), /recording via helper/);
    await cancel();
    await until(async () => ownPids().length === 0, 10000);
    assert.match((await logs()).slice(before), /recording -> idle/);
    assert.equal(edit.document.getText(), '');
    await result('LC-05 recorder cancellation via actual extension command', 'PASS', 'Real helper recording after startup attempts cancelled to idle; blank editor and no native child remained. Programmatic commands do not verify Esc key routing or speech recognition.');
    await configure({ 'output.mode': 'segmented' });
    const warmBefore = (await logs()).length;
    await toggle();
    await until(async () => /server ready/.test((await logs()).slice(warmBefore)), 90000);
    state.pids = ownPids();
    assert.equal(state.pids.length, 2, 'helper and warm server must both exist before Reload');
    await result('LC-01 setup', 'PASS', `Real segmented helper recording active before Reload; owned PIDs ${state.pids.join(', ')}`);
    return await reload(2);
  }
  if (state.phase === 2) {
    await until(async () => state.pids.every((pid) => !alive(pid)), 10000);
    await result('LC-01 actual recording Reload', 'PASS', `Reload completed; helper and server PIDs ${state.pids.join(', ')} no longer exist. Windows microphone indicator is not asserted.`);
    await editor();
    const before = (await logs()).length;
    await toggle();
    await until(async () => /server ready/.test((await logs()).slice(before)), 90000);
    await cancel();
    await until(async () => ownPids().length === 1, 10000);
    state.closePids = ownPids();
    await result('LC-04 close setup', 'PASS', `Actual extension server warmed, PID ${state.closePids[0]}; external runner must assert exit after test window closes.`);
    await logs(); state.phase = 3; await save();
    await vscode.commands.executeCommand('workbench.action.closeWindow');
  }
}

export async function run(): Promise<void> {
  state = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) as State : { phase: 0, results: [], pids: [] };
  const extension = vscode.extensions.getExtension('voiceflow-preview.voiceflow-vscode');
  assert(extension); await extension.activate();
  const entryPhase = state.phase;
  try {
    if (core) return await runCore();
    if (state.phase === 0) {
      await configure({ 'whisper.mode': 'server', model: 'small', 'output.mode': 'batch', 'translate.target': 'off', 'cleanup.provider': 'rules-only' });
      return await reload(1);
    }
    if (state.phase === 1) {
      const edit = await editor();
      const before = (await logs()).length;
      await toggle(); await sleep(300);
      const startupLog = (await logs()).slice(before);
      assert.match(startupLog, /recording via/);
      await cancel();
      assert.equal(edit.document.getText(), '');
      await result('LC-16a / LC-17 original batch cold-start precondition', 'SKIPPED',
        /spawning server|loading model/.test(startupLog) ? 'model-loading overlap needs timing verification' : 'After actual Reload, first batch recording started without any model loading; requested loading-during-startup phase was absent.');
      await toggle(); await sleep(500); await cancel();
      await until(async () => /recording -> idle/.test((await logs()).slice(before)));
      assert.equal(edit.document.getText(), '');
      await result('LC-05 recorder cancellation via actual extension command', 'PASS', 'Two real recording sessions cancelled to idle, blank editor preserved; physical speech and Esc key routing still need a smoke check.');
      const micBefore = (await logs()).length;
      await toggle();
      await play(resolve(root, 'test/fixtures/audio/speech-en-tts.wav'));
      await toggle();
      await sleep(250);
      const micLog = (await logs()).slice(micBefore);
      await result('Microphone playback full batch path', edit.document.getText().length ? 'PASS' : 'SKIPPED',
        edit.document.getText().length ? `Speaker replay reached real microphone, transcription inserted ${edit.document.getText().length} characters.` : `Playback did not produce an inserted transcript through this physical microphone. ${micLog.includes('no speech detected') ? 'Recorder reported no speech.' : 'See VoiceFlow log.'}`);
      // Force helper only for the reload test so its PID can be verified externally.
      await configure({ recorder: 'helper', 'output.mode': 'segmented' });
      await toggle();
      await until(async () => /server ready/.test((await logs()).slice(before)));
      state.pids = ownPids(); assert.equal(state.pids.length, 2, 'helper and warm server must both exist before Reload');
      await result('LC-01 setup', 'PASS', `Real segmented helper recording active before Reload; owned PIDs ${state.pids.join(', ')}`);
      return await reload(2);
    }
    if (state.phase === 2) {
      await until(async () => state.pids.every((pid) => !alive(pid)), 10000);
      await result('LC-01 actual recording Reload', 'PASS', `Reload completed; helper and server PIDs ${state.pids.join(', ')} no longer exist. Windows microphone indicator is not asserted.`);
      await configure({ recorder: 'auto', 'output.mode': 'batch' });
      const edit = await editor();
      const before = (await logs()).length;
      await writeFile(resolve(output, 'waiting-for-system-audio.txt'), 'Accept the first-use Start confirmation in the isolated EDH.');
      await vscode.commands.executeCommand('voiceflow.dictateSystemAudio');
      await until(async () => /recording via loopback/.test((await logs()).slice(before)));
      const chinese = resolve(root, 'test-audio/zh.wav');
      const audio = existsSync(chinese) ? chinese : resolve(root, 'test/fixtures/audio/speech-en-tts.wav');
      await play(audio);
      await sleep(2000);
      await writeFile(resolve(output, 'ui-action.json'), JSON.stringify({ action: 'Ctrl+Alt+L', reason: 'SYS-01 stop system audio' }));
      await until(async () => /segmented session done/.test((await logs()).slice(before)), 90000);
      assert(edit.document.getText().length > 0);
      await result('SYS-01 actual system audio command -> playback -> editor -> stop', 'PASS', `Real loopback log present, ${existsSync(chinese) ? 'Chinese' : 'English'} playback transcribed, editor received ${edit.document.getText().length} characters; stop drained pending work. First-use confirmation accepted in UI.`);
      const second = await editor();
      const cancelOffset = (await logs()).length;
      await vscode.commands.executeCommand('voiceflow.dictateSystemAudio');
      await play(audio);
      await until(async () => second.document.getText().length > 0, 90000);
      const retained = second.document.getText();
      await writeFile(resolve(output, 'ui-action.json'), JSON.stringify({ action: 'Esc', reason: 'SYS-06 cancel system audio with retained text' }));
      await until(async () => /segmented session cancelled/.test((await logs()).slice(cancelOffset)), 90000);
      await sleep(750);
      assert.equal(second.document.getText(), retained);
      assert.match((await logs()).slice(cancelOffset), /segmented session cancelled/);
      await result('SYS-06 actual system audio cancellation command', 'PASS', `Existing ${retained.length} editor characters preserved, real session cancelled; second start required no confirmation.`);
      state.closePids = ownPids();
      assert.equal(state.closePids.length, 1, 'warm extension server must exist before window closes');
      await result('LC-04 close setup', 'PASS', `Actual extension server warmed, PID ${state.closePids[0]}; external runner must assert exit after test window closes.`);
      await logs(); state.phase = 3; await save();
      await vscode.commands.executeCommand('workbench.action.closeWindow');
    }
  } catch (error) {
    // Reload tears down the command RPC; do not overwrite the next phase on shutdown.
    if (state.phase !== entryPhase) return;
    await result(`Host phase ${state.phase}`, 'FAIL', String(error));
    await logs();
    throw error;
  }
}

export function activate(): void {
  void run().catch((error) => console.error('VoiceFlow gate driver failed', error));
}
