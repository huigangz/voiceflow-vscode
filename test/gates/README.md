# Windows gate checks

These checks supplement `npm run test:ci`; they intentionally run outside Vitest and its `vscode` mock. They do not modify production source or the user's normal VS Code settings. Reports and isolated VS Code profiles remain under ignored `test-results/gates/`; the harness does not delete directories.

## Run

```powershell
npm run test:gates:native
npm run test:gates:desktop
npm run test:gates:host
npm run test:gates:host-core
```

- `native`: real `bin/whisper-server.exe`, helper microphone, ONNX small-q8, WASAPI loopback and Silero. Requires `offline-model/ggml-small.bin`, `offline-model/onnx/onnx-community/whisper-small`, bundled binaries, a microphone and an audio output device. Uses the committed synthetic English speech fixture. It plays audible test audio locally. Results: `native.json` including native logs. Startup checks exercise the real session coordinator with real engines; they do **not** establish that the extension reaches that phase under the manual checklist's configuration.
- `desktop`: an installed VS Code runs editor insertion/undo, terminal input without Enter, actual clipboard, editor focus drift, segmented insertion/cancellation and actual built-in Chat drafts. The terminal is a real VS Code pseudoterminal with an input observer, so it never executes shell commands. Transcription is bypassed in these insertion checks. The clipboard is restored after testing. Results: `desktop.json`. A failure exits nonzero; known failures are not suppressed.
- `host`: a companion test extension drives the real VoiceFlow extension across actual Reload Window operations. An external Node process checks the warm server PID after the final window closes. Requires the same native assets. The isolated profile has no signed-in LLM account and uses rules-only cleanup. First-use system-audio confirmation and two keys need a desktop driver (or an operator): accept **Start**, then follow `ui-action.json` for **Ctrl+Alt+L** and **Esc**. This session used Computer Use to perform those UI actions. The runner waits up to 90 seconds for each requested key. It uses local `test-audio/zh.wav` if present, otherwise the committed synthetic English fixture; the report states which was used. Results: `host.json`, `host-voiceflow.log`. VS Code process exit status is separate from per-check results.
- `host-core`: opt-in subset of the real host driver: programmatic startup/cancel commands without waiting for recorder readiness, recording cancellation, actual Reload during segmented helper recording, and window close with a warm server checked externally. Requires installed VS Code, bundled server/helper, `offline-model/ggml-small.bin`, and a working microphone. Uses rules-only cleanup with no LLM authorization, UI interaction or speaker playback. Results: `host-core.json`, `host-core-voiceflow.log`, preserving full-host reports. It opens an isolated EDH and does not verify keybindings, system audio, speech recognition, or the Windows microphone privacy indicator.

VS Code is located at the usual per-user installation path. Set `VOICEFLOW_CODE_EXE` to use another installed `Code.exe`. Host tests open a visible isolated EDH; insertion integration tests use the extension test runner. Native assets are not downloaded by these scripts.

## Interpretation

A component PASS is not a whole manual gate PASS. In particular:

- Direct command calls do not assert every keybinding `when` clause. Host SYS checks do exercise the real stop/cancel keys when driven through the UI.
- Controlled segment transcription tests prove FIFO/cancel/insertion behavior, not speech recognition quality or one-character VAD retention.
- Actual Chat draft tests do not exercise microphone capture, focus capture at dictation start, account authorization, or an LLM request.
- The host microphone replay attempt reports SKIPPED when speaker playback does not reach the microphone. It must not convert silence into a dictation PASS.
- Batch `target=off` starts recording without preloading the model. Segmented/off starts model warmup fire-and-forget; loading does not imply `startupActive`. The original LC-16a/LC-17 loading-during-startup preconditions were invalid. Corrected checks require recorder startup readiness evidence for target=off, or preparing admission evidence for target=en. Core startup checks issue a second command 10ms after the start command without awaiting readiness; they require `session startup cancelled` and the appropriate preceding stage log, otherwise report SKIPPED. Recording cancellation does not substitute for startup cancellation. Historical full-host results are retained.
- Host LC-01 currently uses segmented mode and explicitly selects the helper, to verify both helper and server PIDs across Reload. The Windows microphone privacy indicator still needs visual verification; this is not the default-addon batch variant.

## Observed regression, 2026-10-04

The original INS-22 failure on VS Code 1.140.0 was reproduced before the fix: `type` emits one document-change event per Chinese character, so matching each event alone missed the drift. The regression checks now also cover previous user typing, single-character and multiline dictation, and replacement of a selection. The fix accumulates changes per document, isolates the undo history, and undoes as many groups as needed to restore the original text. The actual desktop suite passes all 11 checks after the fix.

The no-focus-hint regression check verifies that microphone command-palette/status-bar routing copies to the clipboard instead of modifying a background editor. Explicit editor/terminal/input hints retain their existing routing. These checks call the same insertion functions as the extension; they do not simulate clicking the status bar or microphone speech.

## Core baseline, 2026-10-10

`npm run typecheck` and `npm run test:gates:host-core` exited 0. The real core report contains 8 PASS entries, including setup checks, with no FAIL or SKIPPED. Logs show target=off target lock followed by startup cancellation for both Esc-command and second-toggle-command before helper readiness; target=en shows preparing → idle with startup cancellation before target lock. A subsequent real helper recording cancelled cleanly. Actual Reload removed helper/server PIDs 23888 and 26328; actual window close removed warmed server PID 12592. No UI automation, speaker playback, LLM authorization or asset download was used. The helper/server baseline leaves physical keybindings, addon/inprocess startup, system audio, speech recognition and microphone indicator checks outstanding; manual gate history is unchanged.
