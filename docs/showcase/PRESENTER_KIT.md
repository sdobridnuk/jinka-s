# Jinka Community Lab presenter kit

Use the checkout launcher in the runbook. The first line of the TUI identifies the source. For a fallback, explicitly select `--mode replay` and introduce the saved MissionID to the audience. Pacing controls the minimum reading interval. The presenter can continue discussing the final result until the allotted time ends.

| Session | Time | Presenter action and narration | Audience prompt and observable outcome |
| --- | --- | --- | --- |
| Lightning, 5 min | 0–1 | Start `showcase S01 --mode local --autoplay --pace fast`. Read the original Tasks API request. | “Which files can we implement independently?” |
| | 1–3 | Follow the four executions and their local checks. Point out that these are deterministic processes. | Ask where the validation test belongs. Show a task's test event. |
| | 3–5 | Read the integration outcome and evidence digest. | “What would convince you to accept the result?” If launch fails, use the S01 replay. |
| Technical, 10 min | 0–2 | Start S02 in LOCAL with normal pace. Explain the exact page-size boundary and the recorded baseline failure. | Ask for the expected page count when the item count equals the page size. |
| | 2–6 | Identify the fix and proof Workers. Follow their separate branches and journal cursor. | Compare a Worker check with the integrated original regression test. |
| | 6–10 | Attach a headless client to the displayed MissionID. Compare its result and evidence with the TUI. | Show the same MissionID in both views. Use S02 replay if the Controller disconnects. |
| Conference, 20 min | 0–4 | Start S03 with normal pace. Explain how the Supervisor partitions the four modules. | Ask which changes might conflict at integration. |
| | 4–10 | Follow execution IDs, the changing tree and test evidence. Leave the result visible for comparison. | The integrated suite verifies the combined modules. |
| | 10–16 | Open S04 explicitly in REPLAY. Trace the failed and independent tasks. | Ask whether integration should advance. Show the actual blocked dependency. |
| | 16–20 | Compare the two results and explain how attach resumes at a cursor. | Invite questions about unknown external effects. The S03 replay covers interruptions in the first half. |
| Workshop, 40 min | 0–8 | Run `showcase list`. Read S02's prompt and acceptance criteria together. | Participants predict which boundary input reproduces the bug. |
| | 8–18 | Start S02 LOCAL with relaxed pace. Follow the tree, tests and integration result. | Participants identify the separate test execution and its evidence hash. |
| | 18–28 | Have participants attach read-only clients to the same mission, noting MissionID, ProjectID and cursor. | Compare each client's final state. Discuss what happens when a client closes. |
| | 28–35 | Run S05 with relaxed pace. Discuss the difference between a verified sanitizer fixture and a general security claim. | Inspect the actual test and its result. |
| | 35–40 | Use S04 replay to discuss a failed Worker and a blocked integration. | Ask what evidence the owner would need before a retry. S02 and S05 also have labeled offline fallbacks. |
