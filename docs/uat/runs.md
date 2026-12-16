# UAT runs

One line per flow per run. Newest at the bottom.

| Date | Commit | Flow | Result | Note |
|---|---|---|---|---|
| 2026-12-15 | 3b2e83f | G3 | fail | Enter blanked the page: an effect returned scrollIntoView's Promise as its cleanup. Fixed in 8b80803. |
| 2026-12-15 | 8b80803 | G3 | pass | Message sent, reply streamed, no console errors (fake model). |
| 2026-12-15 | 8b80803 | G1 | pass | First visit signs in; reusing the link returns "invalid or already used". |
| 2026-12-15 | 8b80803 | G2 | pass | New thread opens, hash set, listed in sidebar. |
| 2026-12-15 | 8b80803 | G3 | pass | Sends on Enter, reply streams, composer clears. No console errors. |
| 2026-12-15 | 8b80803 | G4 | pass | Shift+Enter gives one two-line message. |
| 2026-12-15 | 8b80803 | G5 | pass | Second message answered in order; newest thread first in sidebar. |
| 2026-12-15 | 8b80803 | G6 | pass | Full reload restores the thread. |
| 2026-12-15 | 8b80803 | G7 | pass | Server restart keeps data and session; socket reconnects; sending works. |
| 2026-12-15 | 8b80803 | G8 | pass | Each thread shows only its own messages. |
| 2026-12-15 | 8b80803 | G9 | pass | Fake-model banner shown. |
| 2026-12-15 | 8b80803 | G10 | not run | Window would not resize (maximized); needs a manual check. |
| 2026-12-15 | 8b80803 | G11 | partial | Dark theme checked only; light needs the system theme switched. |
| 2026-12-15 | 8b80803 | G12 | not run | Needs the real model. |
| 2026-12-15 | ad9f6fe | G3 | pass | Real model (Claude Opus 5.5): reply streamed and stored. |
| 2026-12-15 | ad9f6fe | G12 | pass | Real model echoed the payload: <img> shown as text, javascript: link dropped, no console output. |
| 2026-12-15 | 05dff91 | G13 | pass | Relative path refused ("workspace must be an absolute path"); scratch workspace accepted. Real model (Opus 5.5). |
| 2026-12-15 | 05dff91 | G14 | pass | "Ran 1 step", expands to read README.md with content; answer quotes "hello desk". |
| 2026-12-15 | 05dff91 | G15 | pass | Diff shown (- hello desk / + hello world); file changed on disk. |
| 2026-12-15 | 05dff91 | G16 | pass | Command, exit code 0 and output shown; answer rendered as a table. |
| 2026-12-15 | 05dff91 | G17 | pass | Stop during sleep 60: step aborted, reply "Stopped", no sleep process left (pgrep). |
| 2026-12-15 | 05dff91 | G18 | pass | Steer reached the same reply, which acknowledged it; one reply, no duplicate. The model ran all five commands in one step, so the steer landed after them. |
| 2026-12-15 | 05dff91 | G19 | pass | Alt+Enter showed "Queued until the running reply ends"; answered after, below. |
| 2026-12-15 | 05dff91 | G20 | pass | "Ran 3 steps" folded with the failed read visible. |
| 2026-12-15 | 05dff91 | G21 | pass | Usage line on every reply; cached tokens above 0 from the second request. |
| 2026-12-15 | 05dff91 | G22 | pass | kill -9 mid sleep 20, restart: step aborted, "Cut off when desk restarted", not re-run, thread continued. Note: the orphaned sleep ran to its end (SIGKILL can't clean up); M3 P adds tree cleanup. |
| 2026-12-16 | 77f957d | M3 real-model check | pass | test/loop/real-model.test.ts with DESK_REAL_MODEL_TEST=1 on claude-opus-5-5: an idle thread with trailing tool results, after a redaction dropped that turn's thinking, was accepted with prefix_mismatch_behavior "error" (Notes from T and Q). |
| 2026-12-16 | 0dce3de | Midway UAT, fake model, Chrome (waves A and B) | G23-G28 pass; G29 partial; G30, G31 pass; G32 not run (window wouldn't resize); connect screen pass; G51-G53 pass; G54 partial; peer-mode setting pass; Y pass | 14 bugs, triaged in docs/uat/triage-2026-12-16.md. The fake model can't call tools; the runs used a scratch preload that scripts tool calls. |
