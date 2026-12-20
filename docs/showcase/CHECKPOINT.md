# Community Lab verification checkpoint

The public CLI in `feature/community-showcase-v1` includes conference presentation at `cfa4ac275611863bf0ce89baa6e786f5c3f9b730` and execution-bound identity labels at `aa35436895befdef76af1411d74dea047914c025`. The Windows Desktop shortcuts use this checkout. The installed DEV 0010 package predates the unified CLI.

## Repeat a presentation

In the candidate checkout, run `.\jinka.cmd run --scenario S02 --source local --view screenplay --autoplay --pace normal`. The selected Controller registers a fresh fixture project. On the result screen, Tab reveals task and execution identity and evidence hashes. Esc ends observation. To revisit an existing mission, use `.\jinka.cmd attach MISSION_ID --source local --view screenplay` with the same Controller configuration. To present the checksum-pinned original run without the Controller, use the S02 run command with `--source replay`. REPLAY stays visible throughout.

On this machine the desktop folder **Jinka — ScreenPlay Demos** contains a local launch shortcut for each accepted scenario. The shortcuts open Windows Terminal directly and set the working directory to the tested checkout. S04 targets the already installed portable Windows Terminal with its isolated close-on-exit profile. This closes its dedicated window after the viewer dismisses the expected failing result and preserves exit code 1. The linked package icons contain seven Windows icon sizes. The existing rehearsal Controller and connection are reused. The worktree's ignored `runtime/showcase/local/connection.json` locates the session.

## Evidence

[Windows Terminal acceptance](SCREENPLAY_ACCEPTANCE.json) records the bound mission, actual journal and snapshot digests, terminal dimensions, emitted 24-bit colors, Worker concurrency visible in the tree and observed exit code for each run. Local raw receipts are available under `runtime/showcase/local/desktop-S*.json` and `conference-wide-S*.json`. Each shortcut was opened through Windows Shell. An in-process QA observer sampled the native full-screen application, opened Details after the final result was held and sent Esc. Timing comes from the Controller. The checks exercise the application's terminal grid and ANSI stream. Display hardware and subjective flicker were outside the measurement.

S04 deliberately produces a failing Worker, one failed test, one successful independent task, a blocked integration and mission exit 1. Both outcomes remain visible in the result. The separate labeled S04 replay uses the original journal. Each published replay retains the original journal digests and a checksum-pinned projection including the recorded artifact names and duration.

The 14 regression files covering TUI, focus, semantic colors, teardown, tree, Worker supervision, recovery policy, project context, mission state, observer, CLI arguments, Director and conference rendering passed 94 tests. The local result is `runtime/showcase/local/conference-regression-final.txt`. ESLint and the Git whitespace check passed. Earlier Windows PowerShell 5.1 and PowerShell 7 handoffs, headless reattachment and ordinary TUI verification are recorded in the same local evidence directory. Live paid inference and a fresh full product build were outside this visual acceptance.

## Model and reasoning visibility

Tab opens Details. Use `[` and `]` to select an individual Worker or the Supervisor. The Agent Tree reserves space for the status and shortens long model names. A tilde marks requested settings. A question mark marks missing evidence. Deterministic local executions show `LOCAL FIXTURE · n/a`. Their configured request can still have an effort such as `low`. Details distinguishes last-turn token observations from attempt totals and displays billed cost only when a numeric amount and currency are recorded.

At `aa35436`, two independent S02 LOCAL missions reached SUCCESS with two Workers each in Windows Terminal. The 120×35 mission was `mission-0fd41973-7921-4b18-bc68-a4173d8d862a`. The 160×45 mission was `mission-15bab9f4-36e1-4133-91d6-a4299a9128a9`. The separate S02 REPLAY retained its recorded Supervisor and Worker identities. The native terminal grid was captured during simultaneous execution and after selecting each role in Details. [120×35 running](BUG_FIX_AND_PROOF/evidence/S02-120x35-running.png) · [160×45 Supervisor Details](BUG_FIX_AND_PROOF/evidence/S02-160x45-supervisor.png) · [all six PNG and native ANSI captures with SHA-256](BUG_FIX_AND_PROOF/evidence/MODEL_REASONING_ACCEPTANCE.json).

The final targeted regression passed 102 tests across 15 suites. A parser-to-journal-to-observer test exercised a model change and the loss of confirmed reasoning on fallback. Real model IDs were checked against archived provider-confirmed benchmark results for DeepSeek and Kimi. This acceptance used local processes, recorded evidence and fixtures. No new paid LIVE inference was performed.

## Protected baseline

The shared Controller remained at its existing address. The prior rehearsal mission retained SHA-256 `74cdb194bbbc6b90675971ecc16a4fbdb898b0b3ee286b95267e3af07e0a9a53`. Local main remained at `5405d425a29677ca699bc4625f4f8896d2b1236b`.

| Protected build | Package SHA-256 | Build receipt SHA-256 |
| --- | --- | --- |
| RC 0007 | `2bc925591a7c7a28f63961bfefbe9ff896b6a37f351a2767040868b5a7cecc89` | `c9665747b24c74e6dddf7c4d79842b1492dcdd24a58cd25992a24cc3b6a4eced` |
| DEV 0009 | `48b3210c9105b8330b171a14f9dad4730c4461f48d0a224940eb1b768121b6f2` | `7e013236cad8a9cf5da081b96aaf14eef886805c448be4de7fc77aa131c83efd` |
| DEV 0010 | `fd11e2c922f73016b3a887b4e056646362d8d3422a6e5f5d5a30f75960bbf39c` | `2ffdce25a457fed150fb6813cc3c90ab0697b1229d6414f98b37b4da42418069` |
