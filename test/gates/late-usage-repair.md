# LC-02 late usage baseline repair — 2026-10-10

Separate repair branch `fix/late-usage-reload-baseline`, based on `24251b6`. This repairs the baseline before transferring the same fix to the mechanical DictationCoordinator extraction.

## Problem and change

The original baseline and extraction both lost canceled-request late usage during actual Reload. VS Code disposes extension subscriptions before asynchronous deactivation finishes, and late globalState writes reject with `Canceled`. The old Output channel was also disposed before late metrics could be written. Those failed reports remain unchanged.

Normal globalState persistence remains. After existing shutdown work and usage flush settle, the extension synchronously saves `translation-usage-recovery.json` in its globalStorage directory. It contains only the two existing buckets with four numeric counters each. Activation normalizes stored and recovered values, takes each counter's maximum and mirrors the result through the existing persistence path. Recovery does not add the snapshots together. Output disposal follows the shutdown promise; logging errors are contained only during shutdown.

No request-count, provider cancellation, process termination, Session or engine behavior was redesigned. This addresses orderly single-host Reload/close. Abrupt termination, disk failure and existing multi-window cumulative-state semantics are outside the durability guarantee. A stale second window can overwrite the shared checkpoint with its own snapshot; this repair does not introduce multi-window accounting.

## Repaired baseline evidence

Windows x64, VS Code 1.141.0, VoiceFlow 0.3.1, existing local small assets and authenticated Codex. The user paused other audio and accepted the system-audio Start confirmation. The committed synthetic English fixture was played and translated into Chinese.

| Check | Result |
|---|---|
| Targeted usage/recovery/actual-extension shutdown tests | 25 PASS |
| Strict CI | 49 files, 592 PASS, 0 skipped |
| Typecheck, build, docs and whitespace checks | PASS |
| Independent specification and code quality reviews | 0 findings / 0 blockers |
| Unchanged real CLI Reload gate | Phase 3, exit 0; 3 PASS, 0 FAIL, 0 skipped, including setup and close |

At Reload, the first translation had inserted Chinese and the second owned strict Codex invocation was still alive. Usage changed from 2 calls / 515 estimated input / 30 estimated output to 2 / 1023 / 30. The old-host late metric after `recording -> idle` matches the recovered store. No second translation outcome appeared. All observed old host/server/CLI creation identities exited, and the final test window close left no owned process alive. The numeric-only checkpoint and the new host's globalState row both contained the recovered totals. CLI tokens are estimates, not provider billing evidence.

Local evidence in the extraction worktree's ignored `test-results/gates/`: `host-llm-baseline-repaired.json`, its VoiceFlow log and profile `1791684288202`. Compiled harness SHA-256: `18f3cc0777db17eb70bd9e47c1c3615708a9bcd11b4eeb6742b5dd46a4234d1f`. Only the PASS detail wording was clarified to name the recovered store; the live process, pending-request, late-metric and increased-usage assertions are unchanged.

## Extraction integration and lifecycle regression

The separate baseline repair `8c85fb8` was cherry-picked as `2cce2dd`. The only conflict was extension composition: Coordinator ownership and shutdown contributions were retained while adding the same checkpoint construction and shutdown tail. All shared recovery source/tests match the baseline; Coordinator source is unchanged. Independent integration specification and quality reviews found no issues.

Fresh extraction strict CI: 50 files, 619 PASS, 0 skipped; typecheck/build/docs/whitespace checks passed. The identical default helper/server host-core harness then ran sequentially against repaired baseline and extraction: each phase 3, exit 0, 8 PASS, 0 FAIL, 0 skipped, with matching check names/statuses. Startup command cancellation, fresh recording cancellation, recording Reload and warm-server window close were exercised; physical keys, speech and microphone indication are outside this core suite. Local evidence: `host-core-{baseline,extraction}-repaired.json` and `host-core-repaired-comparison.json`.

## Repaired live comparison

The user accepted Start in the isolated extraction window. With the identical compiled harness and committed public audio, repaired extraction also reached phase 3, exit 0: 3 PASS, 0 FAIL, 0 skipped, including setup and close. Check names/statuses and compiled SHA-256 match the repaired baseline.

| Side | Calls before/after | Estimated input before/after | Estimated output before/after |
|---|---|---|---|
| Repaired baseline `8c85fb8` | 2 / 2 | 515 / 1023 | 30 / 30 |
| Repaired extraction `2cce2dd` | 2 / 2 | 515 / 1023 | 32 / 32 |

Each side independently showed a real first Chinese insertion, an owned second strict CLI invocation alive at Reload, all observed old creation identities exited, no second translation outcome, and a post-idle late metric matching the recovered store. Each numeric checkpoint and new activation's globalState row agrees. First-response output variation reflects live model output; no equality of model text or provider billing is claimed. Neither repaired Extension Host log contains the prior `Channel has been closed` error.

Local evidence: `host-llm-{baseline,extraction}-repaired.json`, their VoiceFlow/Extension Host logs, `host-llm-repaired-comparison.json` and profiles `1791684288202` / `1791684711279`. Original failing reports and independent diagnostic probes are preserved.

LC-02 is now PASS for this real request-in-flight Reload scenario on both repaired sides. PR1 still needs its other same-environment manual comparisons; this repair does not make PR1 merge-ready. PR2/PR3 remain unstarted. No main merge, push or deletion was performed.
