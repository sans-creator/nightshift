# Dependency Night Shift — Spec

A team of AI agents that upgrades a repo's dependencies overnight, fixes whatever breaks,
and only opens a PR when tests pass and the SonarQube quality gate is green.
In the morning, the dev opens a Morning Report instead of a wall of red Dependabot PRs.

## Stack
- Runtime: Node.js >= 22.18, TypeScript, pnpm
- Agents: Omega (`@future-agi/omega`, `@future-agi/omega-core`) — crew + DurableRunController/DurableRunWorker
- Coding: Tirion headless (`tirion --prompt ... --format result-json --prompt-permission-mode fail-on-ask --timeout N`)
- Quality: SonarQube Cloud (Web API + sonar-scanner / GitHub Action), Tirion Vortex checks if available
- Git/PR: `git` + `gh` CLI
- Morning Report: Next.js app (`/report`) reading `data/events.jsonl` + `data/state.json`
- LLM: cheap model for agent reasoning (Gemini Flash / DeepSeek / Groq), budget cap in Omega

## Repo layout
```
nightshift/
  AGENTS.md               # instructions for Tirion (how to build this repo)
  README.md
  src/
    index.ts              # entry: submit job + start DurableRunWorker
    crew.ts               # Omega app, agents, crew definition
    agents/
      scout.ts            # find outdated deps, rank by risk
      upgrader.ts         # bump one package, run tests, call Tirion to fix breakage
      gatekeeper.ts       # sonar analysis + quality gate + vuln check -> PR or rollback
      reporter.ts         # write events + build morning summary
    tools/
      npm.ts              # npm outdated / install / test (child_process, timeouts)
      tirion.ts           # headless Tirion wrapper -> typed result
      sonar.ts            # SonarQube Cloud Web API (quality gate, issues, measures)
      git.ts              # branch, commit, reset, push, gh pr create
    state/
      store.ts            # durable store config (FileDurableRunStore -> data/runs)
      events.ts           # append-only events.jsonl writer
  data/                   # runtime output (gitignored except sample)
    sample-events.jsonl   # mock data for UI dev
  web/                    # Next.js Morning Report
  .github/workflows/sonar.yml
  sonar-project.properties
```

## Job flow (one night = one job)
1. **Scout**: run `npm outdated --json` in TARGET_REPO. Build queue of `{pkg, from, to, bump: patch|minor|major}`.
   Order: patch -> minor -> major. Skip list from config. Persist queue.
2. For each queue item (each item = one durable step, checkpointed before and after):
   1. **Upgrader**: `git checkout -b nightshift/<pkg>-<to>` from main; install new version; run build + tests.
   2. If tests fail: call Tirion headless with the failing output + package changelog hint:
      "Upgrade <pkg> from X to Y broke these tests: <log>. Fix the code (not the tests unless they're wrong). Keep changes minimal."
      Retry tests. Max 2 Tirion attempts per package.
   3. **Gatekeeper**: run Sonar analysis on the branch; check quality gate + no new vulnerabilities/hotspots.
   4. Pass -> push + `gh pr create` with summary. Fail -> reset branch, mark `skipped` with reason.
   5. **Reporter**: append event(s).
3. After queue: Reporter writes `data/summary.json` (morning report data).

## Pull-the-plug requirement
- Every step boundary is checkpointed by Omega's durable store.
- Item status lives in `data/state.json`: `pending | in_progress | done | skipped | failed`.
- On restart, `in_progress` items are reset (git reset --hard to main, delete branch) and retried; `done` items are never redone.
- Demo: start run -> kill process mid-package -> restart -> log shows "Resuming from item 7/23".

## Event schema (`data/events.jsonl`, one JSON per line)
```json
{"ts":"2026-12-19T23:14:02Z","runId":"night-2026-12-19","agent":"upgrader","type":"tests_failed",
 "pkg":"axios","from":"0.27.2","to":"1.7.9","bump":"major","attempt":1,
 "message":"3 tests failed in src/api/client.test.ts","durationMs":41200,"costUsd":0.012}
```
Types: `job_started, queue_built, item_started, installed, tests_passed, tests_failed, tirion_fix_started,
tirion_fix_done, sonar_passed, sonar_failed, pr_opened, item_skipped, item_failed, resumed, job_finished, heartbeat`.
Heartbeat every 5 min (proves 6h unattended run in the log).

## Morning Report (UI focus)
- Hero: "While you slept: 6h 12m, 23 packages checked, 17 upgraded, 4 fixed by Tirion, 2 skipped"
- Timeline of the night (scrubbable), agent lanes (Scout/Upgrader/Gatekeeper/Reporter)
- Per-PR cards: diff stats, what broke, what Tirion changed, Sonar gate badge, one-click "Open PR"
- Before/after: outdated count, known vulns, Sonar rating
- "Needs you" section: skipped/risky majors with reason
- Resume marker on the timeline where the plug was pulled
- Cost of the night (USD) from budget

## Safety
- Never push to main. Only `nightshift/*` branches.
- Omega USD budget cap for the whole job.
- Tirion in `fail-on-ask` mode; per-call timeout.
- Hard timeout on install/test commands.
