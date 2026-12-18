# Dependency Night Shift

An overnight agent crew that upgrades your outdated dependencies, repairs the breaking ones with
Tirion, checks every change with SonarQube Cloud, and leaves a Morning Report instead of a wall of
red PRs.

- Live Morning Report (built from a real run): https://sans-creator.github.io/nightshift/
- Quality gate: [![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=sans-creator_nightshift&metric=alert_status)](https://sonarcloud.io/dashboard?id=sans-creator_nightshift)
  [![Coverage](https://sonarcloud.io/api/project_badges/measure?project=sans-creator_nightshift&metric=coverage)](https://sonarcloud.io/dashboard?id=sans-creator_nightshift)

![Morning Report](docs/report.png)

## The problem

Dependabot opens a pull request per outdated package. The easy ones are merged, and the breaking
ones sit red until someone has time. Nobody fixes them, and nobody can tell from the list which red
PR is a real problem and which is noise.

## What happens in one night

```mermaid
flowchart LR
  subgraph Omega["Omega durable run (journal + file store, crash-resumable)"]
    S[Scout<br/>npm outdated, queue] --> U[Upgrader<br/>branch, install, build/lint/test]
    U -- checks fail --> T[Tirion repair<br/>resumable session]
    T --> U
    U --> G[Gatekeeper<br/>staging Sonar scan + judge]
    G -- regression --> F[Tirion fixes Sonar findings]
    F --> G
    G -- accepted --> PR[Push + open PR]
    G -- rejected --> RB[Rollback<br/>nothing reaches GitHub]
    PR --> R[Reporter<br/>summary.json]
    RB --> R
  end
  R --> UI[Morning Report]
```

Per package the Upgrader bumps the version on its own branch and runs the scripts the target
actually defines (build, lint, test). Only code failures go to Tirion. The Gatekeeper then scans the
candidate with Sonar, and only an accepted candidate is pushed and turned into a PR. The Reporter
writes `data/summary.json`, which the static site in [`web/`](web) renders.

## How each sponsor tool is used

### Omega (Future AGI)

- Orchestration: a four-task crew (scout, upgrader, gatekeeper, reporter) built with `createOmega`
  and `defineCrew` in [`src/agents/crew.ts`](src/agents/crew.ts).
- Durability: `DurableRunController`, `DurableRunWorker` and a `FileDurableRunStore` in
  [`src/index.ts`](src/index.ts), plus a file-backed Omega journal under `data/`.
  The run id is deterministic per date, and the kickoff `executionId` is the run id.
- Crash-resume: completed steps replay from the journal, in-doubt steps are released and re-run, and
  every step is written to be idempotent. A test kills the app mid-upgrader and checks that a fresh
  app skips the scout and re-runs the upgrader
  ([`crew.journal.test.ts`](src/agents/crew.journal.test.ts)).
- The Tirion session id is persisted before the call
  ([`upgrader.ts`](src/agents/upgrader.ts)), so after a `kill -9` the same session is resumed.
- A Tirion child survives its parent (it has its own process group). Its pid and `/proc` start time
  are stored in state, and on restart it is killed only if the pid, start time and session id all
  match ([`orphan.ts`](src/tools/orphan.ts), [`orphans.ts`](src/agents/orphans.ts)).

### Tirion (Sonar)

- Headless repair of breaking upgrades, with caller-assigned session ids and `--resume-existing`
  ([`tirion.ts`](src/tools/tirion.ts)). Session ids are per run instance, so a rerun on the same
  day does not collide with an earlier one.
- Listen to Tirion: a call that leaves the git tree unchanged is a diagnosis. The item is skipped
  with "Tirion examined the failure and made no changes: ...", with no retry loop.
- Test guard: if Tirion changes or deletes tests, the candidate is rejected
  ([`test-guard.ts`](src/agents/test-guard.ts)). The prompt also forbids it.
- Dead-dependency rule: if Tirion replaces a package with a built-in, the PR becomes "remove
  unused X" or "replace X with Y" ([`usage.ts`](src/tools/usage.ts)).
- Sonar feedback loop: when Sonar rejects a repair, the new issues are sent back into the same
  Tirion session ([`feedback.ts`](src/agents/feedback.ts)).

### SonarQube Cloud

- The Free plan refuses data for non-main branches. The Gatekeeper therefore scans the candidate
  as the main branch of a separate staging project, and compares 8 measures with the baseline project
  (bugs, vulnerabilities, security hotspots, code smells, three ratings, coverage). See
  [`scanner.ts`](src/tools/scanner.ts), [`sonar.ts`](src/tools/sonar.ts) and
  [`gatekeeper.ts`](src/agents/gatekeeper.ts).
- Any count that rises, any rating that worsens, or a coverage drop beyond the tolerance rejects the
  candidate. A rejected candidate is never pushed.
- Network errors while waiting for the analysis are retried until the timeout, and are never a verdict.
- This repo's own CI waits on the quality gate (`sonar.qualitygate.wait=true` in
  [`sonar-project.properties`](sonar-project.properties)).

## Evidence from real runs

Target: [sans-creator/orders-api](https://github.com/sans-creator/orders-api). Event logs are archived
locally; [`PROGRESS.md`](PROGRESS.md) has the notes.

| Run | What happened | Link |
| --- | --- | --- |
| 1 | cors: the Upgrader ran a `build` script the target lacks, called Tirion twice, and reported a false reason. Fixed by the failure classifier and by acting on Tirion's "no changes". | [`45e821f`](https://github.com/sans-creator/nightshift/commit/45e821f) |
| 2 | dayjs: the clean path worked, but the Gatekeeper waited 19 minutes for branch data the Free plan never provides. Led to the staging-project design. | [`PROGRESS.md`](PROGRESS.md) |
| 3 | First PR through the staging scan (cors). | [#1](https://github.com/sans-creator/orders-api/pull/1) |
| 4 | Full queue: 12 PRs, 4 Tirion repairs. Sonar rejected Tirion's glob fix (bugs 0 -> 1, reliability rating 1 -> 4) and it was rolled back. | [#2](https://github.com/sans-creator/orders-api/pull/2) to [#13](https://github.com/sans-creator/orders-api/pull/13) |
| 4 review | Three PRs closed after review, each producing a new rule: chalk replaced by a built-in (dead dependency), eslint 10 broke `npm run lint` (lint is now verified), Tirion deleted a test (test guard). The closing comments explain each. | [#6](https://github.com/sans-creator/orders-api/pull/6), [#9](https://github.com/sans-creator/orders-api/pull/9), [#13](https://github.com/sans-creator/orders-api/pull/13) |
| 5 | Same rules applied: remove unused chalk, eslint with a flat config, uuid without touching tests. The other open PRs were skipped as "PR already open". | [#14](https://github.com/sans-creator/orders-api/pull/14), [#15](https://github.com/sans-creator/orders-api/pull/15), [#16](https://github.com/sans-creator/orders-api/pull/16) |
| 5, glob | Tirion refused to edit an obsolete test and explained why. It was reported as a skip with its explanation, not as a failure. | [Morning Report](https://sans-creator.github.io/nightshift/) |
| 6 | Pull-the-plug: `kill -9` mid-Tirion on glob. After restart the run logged "Resuming from item 11/14" and `tirion_session_resumed` with the same session id, then finished with the target on main. | [`PROGRESS.md`](PROGRESS.md) |
| 7 | Restart after a crash killed the orphaned Tirion process group and resumed. | run log: "killing orphaned child process group" |

## Engineering quality

- 451 tests (vitest, run in CI), coverage about 98% on the measured code (`pnpm test:coverage`).
- `web/lib` is measured. The `.tsx` components only render and are excluded in
  `sonar-project.properties`, with a comment saying why.
- TypeScript strict, ESM, no `any`, ESLint, and CI running typecheck, lint, tests with coverage, the
  web build and the Sonar scan: [`ci.yml`](.github/workflows/ci.yml). The Pages deploy is
  [`pages.yml`](.github/workflows/pages.yml).
- All shell calls go through [`src/tools`](src/tools) with timeouts and captured output.

## Run it yourself

Prerequisites: Node 22.18 or newer, pnpm, `gh` logged in, the `tirion` CLI, a SonarQube Cloud
organisation with a baseline project and a staging project, and a target repository on GitHub.

Copy `.env.example` to `.env` and fill in:

```text
TARGET_REPO_PATH  TARGET_REPO_SLUG  SONAR_TOKEN  SONAR_ORG  SONAR_REGION
SONAR_PROJECT_KEY  TARGET_SONAR_PROJECT_KEY  STAGING_SONAR_PROJECT_KEY
TIRION_TIMEOUT_SEC  MAX_TIRION_CALLS_PER_RUN  MAX_TIRION_ATTEMPTS_PER_PKG
RUN_BUDGET_USD  HEARTBEAT_INTERVAL_SEC  OMEGA_STORE_KEY  WORKER_IDLE_TIMEOUT_SEC
optional: COVERAGE_TOLERANCE_PCT  MAX_ITEMS_PER_RUN  OMEGA_HOME  TARGET_BASE_BRANCH
```

`TARGET_BASE_BRANCH` defaults to the remote default branch (`git symbolic-ref refs/remotes/origin/HEAD`).
Before any upgrade the base branch must pass the target's own build, lint and test; if it is red the
night ends with a `baseline_failed` event. Nightshift commits in the target run with `HUSKY=0`, so a
developer's git hooks (husky, lint-staged) never gate them. `--no-verify` is never used.

```sh
pnpm install
pnpm build
pnpm night                          # runs the night
pnpm report -- --data data          # rebuild data/summary.json from an events/state dir
pnpm build:web                      # static Morning Report into web/out
```

## Honest limits

- The target is a purpose-built fixture with known breakages, not a random production repo.
- The staging-project scan is a workaround for the Free plan. It scans one candidate at a time and
  adds minutes per package.
- The Sonar to Tirion feedback loop is unit-tested but has not fired in a real run. No archived
  event log contains `sonar_feedback_started`.
- Costs are Tirion-reported estimates, not a bill.
- The `orphan_killed` event was added after run 7, so the archived run 7 shows the kill only in its log.

## How it was built

Tirion wrote the code, following [`SPEC.md`](SPEC.md) and the prompts in
[`TIRION_PROMPTS.md`](TIRION_PROMPTS.md). Claude Code was used as a planning and review assistant:
writing prompts, reviewing diffs, and running the real tests against the target.
