# ScreenPlay video acceptance

| Scenario | Mission result | Integration | Workers | Tests passed / failed | Duration | Visual acceptance |
|---|---|---|---:|---:|---:|---|
| S01 | SUCCESS | SUCCESS | 4 | 4 / 0 | 90.4s | VERIFIED_SUCCESS |
| S02 | SUCCESS | SUCCESS | 2 | 2 / 0 | 38.8s | VERIFIED_SUCCESS |
| S03 | SUCCESS | SUCCESS | 4 | 4 / 0 | 68.9s | VERIFIED_SUCCESS |
| S04 | FAILED | BLOCKED | 2 | 1 / 1 | 33.5s | VERIFIED_DIAGNOSTIC |
| S05 | SUCCESS | SUCCESS | 2 | 2 / 0 | 38.2s | VERIFIED_SUCCESS |

The manifest binds each recording to its mission, source revision, journal hash and three decoded frames. S04 is a controlled failure exercise. Its failed test and blocked integration are part of the recording.
