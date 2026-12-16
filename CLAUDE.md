# desk

A self-hosted AI agent workspace: you talk to it in a browser, it acts through tools, and it can edit itself. Bun 1.4.5 + TypeScript + SQLite + React. Licence Apache-2.0, by Taimoor Chatha.

Read `docs/spec/m1.md` before changing code. Shared types live in `src/types.ts`.

## Code rules (the owner must be able to read every line)
- Plain, linear code. Early returns. Name complex conditions with variables.
- Comments only for *why* or a bird's-eye view, never *what*.
- No new dependency without the owner's approval. No abstractions used once.
- No file over 500 lines. Each commit: at most 150 lines of code and 150 of tests.
- Bun-specific APIs stay in `src/store/`, `src/http/` and process-spawning code.
- Validate at the boundaries (HTTP bodies, model output, files); trust internal calls.

## desk invariants (never break these)
1. **The event log is the truth.** Every state change is an event appended through `appendEvent`. Projections are rebuilt from the log.
2. **History is append-only.** Never edit or delete an earlier event. A thread's system prompt is fixed at `thread.created`. Assistant content is stored exactly as the API returned it.
3. **The request builder is pure.** Same events in, same bytes out. Request N must be a prefix of request N+1.
4. **One owner for reply state** (`src/loop/reply.ts`). Nothing else tracks whether a thread is running.
5. **Nothing whose cost grows with history runs on the request path.**
6. **Security:** bind to 127.0.0.1; every HTTP and WebSocket request passes the Host/Origin/session guard; never render model or tool output as HTML.

## Commands
- `bun run dev`: run desk with data in `.desk-dev/` (uses `DESK_LLM=fake` if no Anthropic credentials)
- `bun test`: all tests, offline, on the fake model
- `bun run typecheck`

## Commits
Conventional commits (`feat(store): ...`), the why in the body. Run tests and typecheck first.
