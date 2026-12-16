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
