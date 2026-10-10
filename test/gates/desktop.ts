/** Runs inside a real isolated VS Code Extension Host, not Vitest's vscode mock. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import { captureTarget, dispatchInsert } from '../../src/insert/dispatcher';
import { SegmentInserter } from '../../src/insert/segmentInserter';
import { SegmentPipeline } from '../../src/segment/pipeline';
import { WhisperError } from '../../src/stt/whisperRunner';

const output = resolve(__dirname);
const logs: string[] = [];
const results: Array<{ name: string; status: string; detail: string }> = [];
const log = (line: string) => logs.push(line);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function check(name: string, fn: () => Promise<string>): Promise<void> {
  try { results.push({ name, status: 'PASS', detail: await fn() }); }
  catch (error) { results.push({ name, status: 'FAIL', detail: String(error) }); }
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, 'desktop.json'), JSON.stringify({ version: vscode.version, results, logs }, null, 2));
  console.log(JSON.stringify(results.at(-1)));
}
async function editor() {
  const doc = await vscode.workspace.openTextDocument({ language: 'plaintext', content: '' });
  const edit = await vscode.window.showTextDocument(doc, { preview: false });
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  return edit;
}

export async function run(): Promise<void> {
  const clipboard = await vscode.env.clipboard.readText();
  try {
    await check('INS-28 editor: actual editor insert and undo', async () => {
      const edit = await editor();
      const text = '自动测试：$HOME ${literal} 中文 English';
      assert.equal(await dispatchInsert(captureTarget('editor'), text), 'inserted-editor');
      assert.equal(edit.document.getText(), text);
      await vscode.commands.executeCommand('undo');
      assert.equal(edit.document.getText(), '');
      return 'literal text inserted exactly; one Undo removed all text';
    });
    await check('INS-28 terminal: actual VS Code terminal transport, no Enter', async () => {
      const emitter = new vscode.EventEmitter<string>();
      let received = '';
      let opened = false;
      // A real VS Code pseudoterminal records input without executing a shell command.
      const terminal = vscode.window.createTerminal({ name: 'VoiceFlow gate input probe', pty: {
        onDidWrite: emitter.event, open: () => { opened = true; }, close() {},
        handleInput: (value: string) => { received += value; },
      } });
      try {
        terminal.show();
        for (let n = 0; n < 200 && !opened; n++) await sleep(25);
        assert(opened, 'terminal must open');
        const text = 'voiceflow_gate_probe';
        assert.equal(await dispatchInsert({ kind: 'terminal', terminal }, text), 'inserted-terminal');
        for (let n = 0; n < 200 && !received; n++) await sleep(25);
        assert.equal(received, text, 'no CR/LF may reach terminal input');
        return 'real terminal received exact text without CR or LF; no shell used';
      } finally { terminal.dispose(); emitter.dispose(); }
    });
    await check('INS-28 none: actual clipboard only', async () => {
      const edit = await editor();
      const text = '没有目标，只进剪贴板';
      assert.equal(await dispatchInsert(captureTarget('none'), text), 'clipboard-no-target');
      assert.equal(await vscode.env.clipboard.readText(), text);
      assert.equal(edit.document.getText(), '');
      return 'clipboard matches; open document remains empty';
    });
    await check('INS-28 no focus hint: background editor is not an insertion target', async () => {
      const edit = await editor();
      const text = '无焦点参数，只进剪贴板';
      assert.equal(await dispatchInsert(captureTarget(undefined), text), 'clipboard-no-target');
      assert.equal(edit.document.getText(), '');
      assert.equal(await vscode.env.clipboard.readText(), text);
      return 'missing focus hint copied text without changing the open editor';
    });
    await check('INS-22: actual editor focus drift automatically undone', async () => {
      const probe = await editor();
      await vscode.commands.executeCommand('type', { text: 'focus probe' });
      await sleep(100);
      assert.equal(probe.document.getText(), 'focus probe', 'precondition: real editor must receive type');
      const edit = await editor();
      assert.equal(edit.document.getText(), '');
      const text = '焦点漂移自动撤销测试';
      const watch = vscode.workspace.onDidChangeTextDocument((event) => log(`drift event: ${event.document.uri} ${JSON.stringify(event.contentChanges.map((c) => c.text))}`));
      const outcome = await dispatchInsert({ kind: 'focused-input' }, text,
        { enabled: true, editorInteracted: false, confirmShown: false });
      log(`drift return: ${outcome}, document=${JSON.stringify(edit.document.getText())}`);
      await sleep(100);
      log(`drift after 100ms: document=${JSON.stringify(edit.document.getText())}`);
      watch.dispose();
      assert.equal(outcome, 'clipboard-focus-drifted');
      assert.equal(edit.document.getText(), '');
      assert.equal(await vscode.env.clipboard.readText(), text);
      return 'real type command hit editor; dispatcher detected document change and undid it; clipboard retained text';
    });
    await check('INS-22: undo preserves existing user typing and selection', async () => {
      for (const text of ['焦点漂移自动撤销测试', '对', '第一行文本\n第二行文本', 'a\nb', '替换选区']) {
        const edit = await editor();
        if (text === 'a\nb') await edit.edit((builder) => builder.setEndOfLine(vscode.EndOfLine.CRLF));
        await vscode.commands.executeCommand('type', { text: '用户刚输入的内容' });
        const before = edit.document.getText();
        if (text === '替换选区') edit.selection = new vscode.Selection(0, 2, 0, 5);
        const selection = edit.selection;
        const outcome = await dispatchInsert({ kind: 'focused-input' }, text,
          { enabled: true, editorInteracted: false, confirmShown: false });
        assert.equal(outcome, 'clipboard-focus-drifted');
        assert.equal(edit.document.getText(), before, `must preserve user typing for ${JSON.stringify(text)}`);
        assert(edit.selection.isEqual(selection), 'undo must restore the original selection');
        assert.equal(await vscode.env.clipboard.readText(), text);
      }
      return 'Chinese, single character, multiline and selection replacement reverted without removing pre-existing typing';
    });
    await check('INS-13: three actual editor segments, including one-character sentence', async () => {
      const edit = await editor();
      const inserter = new SegmentInserter(captureTarget('editor'), log);
      const sentences = ['第一句。', '对', '第三句。'];
      let expected = '';
      for (const text of sentences) {
        await inserter.insertSegment(text);
        expected += text;
        assert.equal(edit.document.getText(), expected);
      }
      await inserter.finishSession();
      assert.equal(edit.document.getText(), expected);
      assert.equal(inserter.stats.inserted, 3);
      return 'each segment appeared in order, 对 retained, no duplicate; transcription/VAD not simulated here';
    });
    await check('LC-09 / SYS-06: cancel in-flight pipeline preserves actual inserted editor segments', async () => {
      const edit = await editor();
      const inserter = new SegmentInserter(captureTarget('editor'), log);
      let secondStarted = false;
      let aborted = false;
      const deleted: string[] = [];
      const pipeline = new SegmentPipeline({
        transcribe: async (_path, signal, segment) => {
          if (segment.index === 1) return { text: '已经插入。' };
          secondStarted = true;
          return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
            aborted = true; reject(new WhisperError('cancelled', 'gate cancel'));
          }, { once: true }));
        },
        cleanup: async (text) => ({ text, outcome: 'rules-only' }),
        insert: (text, _segment, visible) => inserter.insertSegment(text, visible),
        deleteWav: async (path) => { deleted.push(path); },
        log, onFatal: (error) => { throw error; }, onBacklogPressure() {}, onBacklogLimit() {},
      });
      for (const index of [1, 2, 3]) pipeline.enqueue({ index, wavPath: `controlled-segment-${index}`, startMs: index * 1000, endMs: (index + 1) * 1000, speechMs: 800 });
      for (let n = 0; n < 200 && !secondStarted; n++) await sleep(10);
      assert(secondStarted);
      assert.equal(edit.document.getText(), '已经插入。');
      pipeline.cancel();
      await pipeline.drained();
      inserter.flushFallback('cancel');
      assert(aborted);
      // cancel() deliberately resolves drained() before in-flight cleanup settles.
      for (let n = 0; n < 200 && deleted.length < 3; n++) await sleep(10);
      assert.equal(edit.document.getText(), '已经插入。');
      assert.equal(deleted.length, 3);
      return 'pending transcription aborted; queued segment discarded; actual editor retained first segment (controlled transcription)';
    });
    await check('INS-20: actual built-in Chat draft insert without sending', async () => {
      await vscode.commands.executeCommand('workbench.action.chat.open');
      await sleep(500);
      const changes: vscode.TextDocument[] = [];
      const watch = vscode.workspace.onDidChangeTextDocument((event) => {
        if (!['file', 'untitled'].includes(event.document.uri.scheme)) changes.push(event.document);
      });
      const text = 'VoiceFlow draft check. Do not send.';
      try {
        const outcome = await dispatchInsert({ kind: 'focused-input' }, text,
          { enabled: true, editorInteracted: false, confirmShown: false });
        await sleep(250);
        log(`Chat outcome=${outcome}; changed documents=${JSON.stringify([...new Set(changes)].map((doc) => ({ uri: doc.uri.toString(), text: doc.getText() })))}`);
        assert.equal(outcome, 'focused-input-attempted');
        assert(changes.some((doc) => doc.getText() === text), 'must observe exact draft in actual Chat document');
        assert.equal(await vscode.env.clipboard.readText(), text);
        return 'actual Chat document contains exact unsent draft; clipboard matches; no send command executed';
      } finally { watch.dispose(); }
    });
    for (const cancel of [false, true]) {
      await check(`INS-26 ${cancel ? 'cancel' : 'normal stop'}: actual Chat draft and clipboard`, async () => {
        const chat = vscode.workspace.textDocuments.find((doc) => doc.uri.scheme === 'chatSessionInput');
        assert(chat, 'actual Chat input document must exist');
        const before = chat.getText();
        const flushes: string[] = [];
        const inserter = new SegmentInserter({ kind: 'focused-input' }, log, async (text) => {
          flushes.push(text);
          await dispatchInsert({ kind: 'focused-input' }, text, { enabled: true, editorInteracted: false, confirmShown: false });
        });
        for (const text of ['第一句。', '对', '第三句。']) await inserter.insertSegment(text);
        assert.equal(chat.getText(), before, 'segments must not be typed incrementally');
        assert.deepEqual(flushes, []);
        if (cancel) inserter.flushFallback('cancel');
        await inserter.finishSession();
        await inserter.finishSession();
        const expected = '第一句。对第三句。';
        for (let n = 0; n < 100 && await vscode.env.clipboard.readText() !== expected; n++) await sleep(10);
        assert.deepEqual(flushes, cancel ? [] : [expected]);
        assert.equal(chat.getText(), cancel ? before : before + expected);
        assert.equal(await vscode.env.clipboard.readText(), expected);
        return cancel ? 'actual Chat draft unchanged; complete cancelled text only in clipboard' : 'actual Chat draft received complete text in one flush, no send; clipboard matches';
      });
    }
  } finally { await vscode.env.clipboard.writeText(clipboard); }
  assert.equal(results.filter((r) => r.status === 'FAIL').length, 0, 'see test-results/gates/desktop.json');
}
