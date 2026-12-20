# Jinka S01 LIVE V2 integration

The product update brings together the unified CLI, autoplay ScreenPlay, full-color TUI, Council approval view, model reasoning provenance and millisecond activity timestamps. It includes Supervisor plan validation, owner quote provenance, evidence identities, worker acceptance recovery and the candidate integration verification used by S01.

Model reputation combines a frozen external snapshot and local verified results. Budget governance tracks external and internal spending policies independently of resource limits. The mission budget and worker deadline changes include input from the Supervisor, Controller validation and plan-versus-actual evidence. Phase diagnostics do not establish independently provider-enforced per-stage deadlines.

The repository keeps the five showcase manifests and the video gallery from PR #36. The historical LIVE verification and the separate API commit are documented in the [mission report](MISSION_EXECUTION_REPORT.md). The [integration manifest](INTEGRATION_MANIFEST.json) records source commits and evidence digests.

## Rollback

Create a rollback branch from current GitHub main. Verify the sealed GitHub merge commit has main as its first parent. Run `git revert -m 1 <verified-merge-sha>` in the rollback branch and validate the result through a new PR. The existing tag, archives and video releases remain at their original references. If later changes depend on the integration, resolve those dependencies in the rollback PR before merging.
