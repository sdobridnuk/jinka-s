# Jinka Community Lab

Autonomous Software Engineering — Live Demonstrations

## Run a mission

From this candidate checkout, start the four-Worker Tasks API story in a normal PowerShell session.

```powershell
.\jinka.cmd run --scenario S01 --source local --view screenplay --autoplay --pace normal
```

The installed package exposes the same arguments through `jinka`. The checkout wrapper selects this revision even when a PowerShell profile defines its own `jinka` function. An interactive Windows Terminal opens the view in the current tab. Other Windows shells hand off to a new Windows Terminal window and return after the child confirms full-screen rendering.

| Presentation pace | Minimum automatic scene time | Use |
| --- | ---: | --- |
| `relaxed` | 8 seconds | Teaching and narrated walkthroughs |
| `normal` | 4.5 seconds | Online conferences and webinars. This is the default. |
| `fast` | 1.8 seconds | Short product presentations |

A scene advances when its evidence is available and its reading time has elapsed. Worker execution, test limits, replay event delivery and budget decisions are independent of pace. The final scene remains visible until the viewer leaves. Space pauses or resumes presentation, Right advances to an observed scene, Left revisits a scene, F1 shows help, and Esc detaches. The presentation timeout applies to obtaining a result.

The conference screen keeps the Agent Tree and Activity visible as the Director follows real stages. Worker roles, states and test results have both a color and a text label. The event feed uses local clock time. Agent Tree labels show the observed model and reasoning when available. A tilde marks a requested value, a question mark marks missing evidence, and LOCAL FIXTURE identifies a deterministic executor. In Details, bracket keys select the Supervisor or a Worker. Requested and effective values, runtime, usage and billed cost are shown separately. Tab opens Details for mission identity, execution identity and evidence hashes. Bracket keys select another task. Arrow keys scroll Activity or the open Details panel. The Result panel stays on screen until Esc. In S04, check the red failure and blocked integration alongside the independent Worker’s successful result.

Windows Terminal renders the conference palette in 24-bit color. Limited terminals use their native palette. A nonempty `NO_COLOR` requests monochrome output. The ordinary interactive TUI keeps its existing theme and controls.

## Choose input, source and view

```powershell
.\jinka.cmd showcase list
.\jinka.cmd run --prompt "Implement a health endpoint and add a test." --config .\project-config.json --project my-project --view none
.\jinka.cmd run --file .\mission.md --config .\project-config.json --project my-project --view tui
.\jinka.cmd showcase S04 --mode replay --autoplay --pace fast
.\jinka.cmd attach MISSION_ID --config .\project-config.json --project my-project --view screenplay --pace relaxed
.\jinka.cmd attach MISSION_ID --config .\project-config.json --view none --after 12
```

Replace the configuration, project and mission identifiers with values from your Controller. Input files must be regular UTF-8 files of up to 64 KiB. Jinka preserves original text, including BOM and line endings, and its SHA-256 in the mission record.

| Source | What the audience sees |
| --- | --- |
| LOCAL | An authenticated Community Lab Controller plans a documented scenario. Local deterministic processes change files and run tests in isolated Git worktrees. Each run receives a fresh project. A custom prompt must match a supported fixture. |
| LIVE | The configured Controller dispatches through its existing Supervisor, Worker pool and authorization and budget gates. For a named scenario select a dedicated project explicitly. |
| REPLAY | A labeled, read-only timeline derived from an earlier Controller execution. The scenario manifest pins the SHA-256. The display includes the original MissionID and outcome. |

Execution clients select a shared Controller via `--config` or `JINKA_CONFIG`. The prepared checkout can also use its local Community Lab connection. Elsewhere the standard project configuration is `config/jinka.json`. Use the same configuration when attaching. An unavailable Controller or unavailable fixture produces an error. Choose REPLAY explicitly if required.

Headless clients print JSONL. Save the submitted MissionID and the last event sequence. An attaching client reads the Controller snapshot and continues after that sequence. Exit 0 denotes success or viewer detachment, 1 a failed mission or invalid invocation, 124 an observation timeout and 130 an interrupt. A disconnected client can reattach to work still owned by the Controller. If submission lost its reply, consult project history before issuing another run. If the journal contains a sequence conflict or gap, inspect the reported cursor and Controller evidence before relying on the result.

## Stories

| ID | Story | Observable result |
| --- | --- | --- |
| S01 | [Idea to code](IDEA_TO_CODE/RUNBOOK.md) | Four Workers implement and integrate the API, validation, tests and README. |
| S02 | [Bug fix and proof](BUG_FIX_AND_PROOF/RUNBOOK.md) | A pagination boundary fails before repair. Independent implementation and test tasks converge. |
| S03 | [Parallel engineering](PARALLEL_ENGINEERING/RUNBOOK.md) | Four independently developed modules pass their integrated test suite. |
| S04 | [Worker failure](WORKER_FAILURE_RECOVERY/RUNBOOK.md) | One Worker exits with code 23. The independent task succeeds and integration is blocked. The mission reports failure. |
| S05 | [Quality and security review](QUALITY_SECURITY_REVIEW/RUNBOOK.md) | Implementation and review tasks validate a local label sanitizer. |

Each story directory includes the exact mission prompt, fixture manifest, acceptance criteria and fallback command. See the [presenter kit](PRESENTER_KIT.md) and [verification checkpoint](CHECKPOINT.md).
