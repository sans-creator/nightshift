# Instructions for Tirion (building this repo)

You are building "Dependency Night Shift". Read SPEC.md first; it is the source of truth.

## Rules
- TypeScript strict mode, ESM, Node >= 22.18, pnpm.
- Use Omega for all agent orchestration (`@future-agi/omega-core`, `@future-agi/omega`).
  Use `createOmega`, `agent(...)`, `defineCrew`, `DurableRunController`, `DurableRunWorker`, `FileDurableRunStore`.
  If unsure about an Omega API signature, check the Omega docs MCP / docs.futureagi.com — do not guess.
- All shell calls go through `src/tools/*` with explicit timeouts and captured stdout/stderr.
- Every agent step must be idempotent and safe to re-run after a crash.
- Never write secrets to code or logs. Read config from `.env` (provide `.env.example`).
- Keep functions small; SonarQube quality gate on main must stay green. Fix any Sonar issue you introduce
  before finishing a task.
- Write unit tests for tools/state (vitest). Coverage matters for the quality gate.
- Commit after each completed task with a clear message.
