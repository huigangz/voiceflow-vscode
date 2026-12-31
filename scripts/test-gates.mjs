/** Opt-in real Windows gate checks; outputs stay in ignored test-results/. */
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const host = process.argv.includes('--host') || process.argv.includes('--host-core');
const desktop = process.argv.includes('--desktop') || host;
const mode = process.argv.includes('--host-core') ? 'host-core' : host ? 'host' : desktop ? 'desktop' : 'native';
const outfile = resolve(root, `test-results/gates/${mode}.cjs`);
await build({ entryPoints: [resolve(root, `test/gates/${host ? 'host' : mode}.ts`)], bundle: true, outfile,
  platform: 'node', format: 'cjs', target: 'node20',
  external: ['vscode', '@picovoice/pvrecorder-node', 'onnxruntime-node'],
  alias: { sharp: resolve(root, 'src/stt/sharpStub.ts') } });
let executable = process.execPath;
let args = [outfile];
let profile;
if (desktop) {
  executable = process.env.VOICEFLOW_CODE_EXE || resolve(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/Code.exe');
  if (!existsSync(executable)) throw new Error('Set VOICEFLOW_CODE_EXE to an installed Code.exe');
  profile = resolve(root, `test-results/gates/profile-${Date.now()}`);
  await mkdir(resolve(profile, 'User'), { recursive: true });
  await writeFile(resolve(profile, 'User/settings.json'), JSON.stringify({
    'voiceflow.whisper.mode': 'server', 'voiceflow.model': 'small',
    'voiceflow.output.mode': 'batch', 'voiceflow.translate.target': 'off',
    'voiceflow.cleanup.provider': 'rules-only', 'workbench.startupEditor': 'none',
    'window.restoreWindows': 'none', 'telemetry.telemetryLevel': 'off',
    'files.hotExit': 'onExitAndWindowClose',
  }));
  args = ['--user-data-dir', profile, '--extensions-dir', resolve(profile, 'extensions'),
    '--extensionDevelopmentPath', root, '--extensionTestsPath', outfile, '--new-window', '--skip-welcome'];
  if (host) {
    // A companion extension survives Reload. --extensionTestsPath exits on Reload.
    const driver = resolve(profile, 'extensions/voiceflow-gate-driver');
    await mkdir(driver, { recursive: true });
    await copyFile(outfile, resolve(driver, 'host.cjs'));
    await writeFile(resolve(driver, 'package.json'), JSON.stringify({
      name: 'voiceflow-gate-driver', publisher: 'voiceflow-local-test', version: '0.0.1',
      engines: { vscode: '^1.90.0' }, main: './host.cjs', activationEvents: ['onStartupFinished'],
      extensionDependencies: ['voiceflow-preview.voiceflow-vscode'],
    }));
    args = args.filter((value) => value !== '--extensionTestsPath' && value !== outfile);
  }
}
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (profile) env.VOICEFLOW_GATE_PROFILE = profile;
env.VOICEFLOW_GATE_ROOT = root;
env.VOICEFLOW_GATE_MODE = mode;
const child = spawn(executable, args, { cwd: root, env, windowsHide: !host, stdio: 'inherit' });
const timeout = setTimeout(() => { console.error(`${mode} checks timed out`); child.kill(); }, 600000);
child.once('error', (error) => { clearTimeout(timeout); console.error(error); process.exitCode = 1; });
child.once('exit', async (code) => {
  clearTimeout(timeout);
  process.exitCode = code ?? 1;
  if (host) {
    try {
      const reportPath = resolve(root, `test-results/gates/${mode}.json`);
      const report = JSON.parse(await readFile(resolve(profile, 'gate-state.json'), 'utf8'));
      if (report.phase !== 3) throw new Error(`Host stopped in phase ${report.phase}`);
      const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      const deadline = Date.now() + 10000;
      while (report.closePids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      const remaining = report.closePids.filter(alive);
      report.results.push({ name: 'LC-04 actual EDH window close', status: remaining.length ? 'FAIL' : 'PASS',
        detail: `After real window close, surviving owned server PIDs: ${JSON.stringify(remaining)}` });
      await writeFile(reportPath, JSON.stringify(report, null, 2));
      if (report.results.some((r) => r.status === 'FAIL')) process.exitCode = 1;
    } catch (error) { console.error(error); process.exitCode = 1; }
  }
});
