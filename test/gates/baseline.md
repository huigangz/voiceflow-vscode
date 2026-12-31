# DictationCoordinator extraction baseline — 2026-10-10

Baseline starts at main `382764d`, with the insertion fixes committed separately before PR1. This records the tested behavior; it does not mark every manual gate complete.

Follow-up: separate LC-02 repair `8c85fb8` and its extraction sync `2cce2dd` passed the same real Reload gate: both 3 PASS, 0 skipped, 0 FAIL, including setup and close. Default host-core regression is also identical at 8 PASS on each side. See [late-usage-repair.md](late-usage-repair.md) for exact evidence and boundaries. The initial results below remain historical evidence.

## Changes fixed before extraction

- Chinese per-character document changes are accumulated per document to detect focused-input drift.
- Undo history is isolated before injection; multiline undo stops when the original document is restored, preserving prior user typing and selection.
- LF/CRLF differences are normalized for drift matching, including multiline text with a short first line. A failing regression was observed before this correction; all 25 focused-input tests then passed.
- Microphone commands without a focus hint copy to the clipboard. Explicit editor, terminal and input hints retain their routing; the system-audio command explicitly selects the editor.
- LC-16/LC-17 now require evidence of recorder startup or translation admission. Model loading alone is not proof of startup: batch/off loads after recording, while segmented/off warms the model in parallel.

## Fresh checks

Windows x64, VS Code 1.141.0, VoiceFlow 0.3.1, local whisper small and ONNX small-q8 assets.

| Check | Result | Scope |
|---|---|---|
| `npm run typecheck` | PASS | TypeScript source and test harness |
| `npm run build` | PASS | Extension bundle |
| `npm run test:ci` | 47 files, 579 PASS, 0 skipped | Existing automated logic and asset checks; skip-policy validation |
| `npm run test:gates:native` | 8 PASS, 0 FAIL | Real engines, cancellation/recovery, helper, WASAPI/Silero, process cleanup; not whole manual gates |
| `npm run test:gates:desktop` | 11 PASS, 0 FAIL | Actual editors, undo, CRLF short-first-line drift, clipboard, terminal transport, Chat drafts and controlled segments |
| `npm run test:gates:host-core` | 8 PASS, 0 FAIL, 0 skipped | Real command startup cancellation, recovery, recording Reload and warm server window close; includes setup entries |

Raw reports and logs remain local under ignored `test-results/gates/`. The October 4 evidence was preserved under `test-results/gates/baseline-2026-10-04/` before rerunning. Reproduce the same commands on the extraction branch; compare per-check results rather than only totals.

## Remaining checks before PR1 merge

LC-02 late usage persistence is complete on both repaired sides; see [late-usage-repair.md](late-usage-repair.md). The following comparisons remain pending:

- Microphone/Chat physical shortcut routing and addon/inprocess recorder-startup cancellation; the same-environment addon/inprocess comparison could not reach the brief startup stage. Host-core invokes commands programmatically; English system-audio stop/Esc keys have already passed the separate user-assisted comparison.
- Actual UI cancellation during batch transcription and inprocess inference (LC-06/LC-10), and segmented in-flight speech (LC-09). Component checks do not replace these.
- Chinese system-audio variation, SYS-06 uncommitted-segment/in-flight cleanup and microphone privacy indication. The English full-host stop/retained-text comparison passed on both sides; October 4 observations remain historical.
- Whole speech-to-insertion and Chat focus characterization after extraction. Desktop checks bypass speech recognition; previous human observations remain historical evidence.

Short-first-line text modified by auto-indent remains a best-effort focused-input limitation. The CRLF correction does not weaken the minimum four-character substring probe.

PR1 may be implemented and reviewed using this baseline, but is not merge-ready until the required same-environment manual comparisons are recorded. PR1 must preserve existing behavior and must not absorb additional fixes.
