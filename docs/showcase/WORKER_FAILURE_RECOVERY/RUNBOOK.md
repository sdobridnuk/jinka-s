# A Worker fails safely

Run `jinka showcase WORKER_FAILURE_RECOVERY --mode local --autoplay`. In WORKERS_RUNNING follow the selected execution. In TESTING inspect the observed exit codes. The failing Worker exits nonzero, the independent task succeeds, and integration is fenced. Recovery requires an owner decision. Esc detaches the viewer.
