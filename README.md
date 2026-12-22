# Dependency Night Shift

[![CI](https://github.com/sans-creator/nightshift/actions/workflows/ci.yml/badge.svg)](https://github.com/sans-creator/nightshift/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=sans-creator_nightshift&metric=alert_status)](https://sonarcloud.io/dashboard?id=sans-creator_nightshift)

**Demo video (2:40):** https://youtu.be/qf4YoJSThnk

## Judge's 2-minute tour

| Criterion | Proof |
|---|---|
| Tirion + Sonar, issues found and fixed in the open | In run 14 Sonar rejected Tirion's 3 NoSQL-injection fixes; with Sonar data flows all 3 passed: [#39](https://github.com/sans-creator/node-express-boilerplate/pull/39), [#40](https://github.com/sans-creator/node-express-boilerplate/pull/40), [#41](https://github.com/sans-creator/node-express-boilerplate/pull/41). Every open Sonar issue on the fork has a verified fix PR ([#37 to #45](https://github.com/sans-creator/node-express-boilerplate/pulls?q=is%3Apr)). Sonar's gate also caught Tirion's own bug in this repo: [d217b1f](https://github.com/sans-creator/nightshift/commit/d217b1f) (S7727/S8786). |
| Omega durability | Crash drills: [pull-the-plug](runs/2026-12-18-pull-the-plug/), [orphan-reaped](runs/2026-12-18-orphan-reaped/), [window-crash](runs/2026-12-18-window-crash/) (see [Crash recovery](runs/README.md#crash-recovery)); 6-hour logs: [overnight](runs/2026-12-18-overnight/), [janitor](runs/2026-12-19-janitor/). |
| Tools together | Every change goes to Tirion; nothing opens a PR until the staging Sonar scan passes: [src/agents/gatekeeper.ts](src/agents/gatekeeper.ts). |
| Merge train | One PR, ten upgrades, npm audit 174 -> 122 (critical 9 -> 6), SonarCloud check passed, humans merge: [PR #50](https://github.com/sans-creator/node-express-boilerplate/pull/50), [runs/2026-12-21-merge-train](runs/2026-12-21-merge-train/). |
| Try it in 1 minute | `pnpm demo`: offline crash-resume through the real Omega crew, see [Live demo](#live-demo-offline-1-minute). |
| Morning Report | https://sans-creator.github.io/nightshift/ |
| Honest limits | [Honest limits](#honest-limits) |

An overnight agent crew that upgrades your outdated dependencies, repairs the breaking ones with
Tirion, checks every change with SonarQube Cloud, and leaves a Morning Report instead of a wall of
red PRs.

- Live Morning Report (built from a real run): https://sans-creator.github.io/nightshift/
- Quality gate: [![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=sans-creator_nightshift&metric=alert_status)](https://sonarcloud.io/dashboard?id=sans-creator_nightshift)
  [![Coverage](https://sonarcloud.io/api/project_badges/measure?project=sans-creator_nightshift&metric=coverage)](https://sonarcloud.io/dashboard?id=sans-creator_nightshift)

![Morning Report](docs/report.png)

## Live demo (offline, 1 minute)

The crash-resume story on camera, with no network, GitHub, SonarQube, npm or Tirion. `pnpm demo`
runs a fake night of 5 packages through the real Omega crew, durable run controller and worker, file
journal, pid lock and crash recovery; only the tools are faked ([src/demo/](src/demo/)). Its data
goes to `./.demo` (gitignored; `DEMO_DIR` overrides it), never to `data/` or the real fork.

```sh
pnpm install
pnpm demo -- --fresh   # kill it (Ctrl+C or kill -9) while it prints "tirion  repairing axios"
pnpm demo              # prints "RESUMED run demo-... from item 3/5, continuing Tirion session ..."
```

The second run skips items 1-2, finishes axios, express (needs you) and zod, prints a summary and
the path of the `summary.json` it wrote. Each step takes `DEMO_STEP_MS` (default 1200 ms).
`--fresh` wipes the demo directory; a finished demo starts over by itself.
[src/demo/crash.test.ts](src/demo/crash.test.ts) runs the same drill with `kill -9` in CI.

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

The `@future-agi/omega-core` APIs this repo uses, and what each does here:

| API | What it does here |
| --- | --- |
| `createOmega` | Builds the Omega app (runtime, orchestrator agent, journal) in [`src/agents/crew.ts`](src/agents/crew.ts). |
| `defineCrew` | Defines the four-task crew: scout, upgrader, gatekeeper, reporter ([`crew.ts`](src/agents/crew.ts)). Each task runs one idempotent step. |
| `FileOmegaDurableTaskJournalStore` (the journal) | File-backed journal under `data/` that records each completed crew step, so a resumed kickoff replays it instead of re-running it. After a crash, `releaseInDoubtSteps` ([`crew.ts`](src/agents/crew.ts)) clears steps journaled as started or failed so they run again. Test: [`crew.journal.test.ts`](src/agents/crew.journal.test.ts). |
| `FileDurableRunStore` | Run store on `data/runs.jsonl` ([`src/index.ts`](src/index.ts)), so a run survives a restart. |
| `DurableRunController` | Submits and tracks the kickoff, with a heartbeat ([`src/index.ts`](src/index.ts)). The run id is deterministic per date and is the kickoff `executionId`. |
| `DurableRunWorker` | Executes queued runs and recovers stale ones; its idle timeout is at least the night window ([`src/index.ts`](src/index.ts)). |

Beyond Omega, in this repo's own code:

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

## Results

Real runs against [sans-creator/node-express-boilerplate](https://github.com/sans-creator/node-express-boilerplate),
a fork of a public Express starter. Every number comes from the archived `events.jsonl` and `summary.json`
of the run. The live [Morning Report](https://sans-creator.github.io/nightshift/) is built from the
overnight run below, and the fork's [pull requests](https://github.com/sans-creator/node-express-boilerplate/pulls?q=is%3Apr)
are the artifacts. Raw logs: [runs/](runs/).

### Overnight run (6h15m, unattended)

- 17:07 to 23:22 UTC on 18 Dec, 6h15m. The longest gap between two events was 5 minutes (75 heartbeats, 10 patrol cycles).
- 39 outdated packages checked. 29 PRs opened, each after a staging Sonar scan.
- Tirion was asked to review 23 passing upgrades: 21 needed no change and 2 got a source change. 12 Tirion fix
  calls repaired failing upgrades. 8 PRs contain Tirion changes. 36 Tirion calls, about $2.48 of Tirion-reported cost.
- 8 items are marked needs-you, and 2 were skipped because a PR was already open:
  - 3 failed to install with a peer-dependency conflict against `eslint-config-airbnb-base`: eslint, eslint-plugin-jest and eslint-plugin-prettier.
  - faker: the run reported "Could not commit". A later verify run showed `faker@6.6.6` is an empty release; Tirion made no changes.
  - validator: "Could not commit", with no cause in the event (the run did not log git's stderr yet).
  - eslint-plugin-security: the Tirion fix passed lint, then pruning removed the plugin as unused and lint failed.
  - mongoose: Tirion returned `exit_classification=incomplete`, which was then unclassified.
  - nodemailer: Tirion edited `jest.setup.js`, but it was reported as "made no changes".

### Bugs this run exposed, and the fixes

These were found in real runs, not designed in advance:

- PR #23 (jest 26 -> 30) committed a new `yarn.lock` instead of updating `package-lock.json`, and its CI failed on `npm ci`.
  Fixed in [`11446a8`](https://github.com/sans-creator/nightshift/commit/11446a8): the package manager is decided once from the base branch,
  and a lockfile integrity check runs before every commit.
- Pruning removed `eslint-plugin-security` that ESLint config still used. Fixed in
  [`2b107ee`](https://github.com/sans-creator/nightshift/commit/2b107ee): config references and shorthand names now count as use, and peer-conflicting
  upgrades retry as one group. The same commit stops deprecated releases such as `faker`.
- Also fixed after this run: the `incomplete` classification, change detection that missed untracked files, and git's stderr in commit failures.

### Sonar janitor

A patrol job that fixes real Sonar issues on the fork's base branch, each fix proven by a staging scan.

- Run 14: 2 fixes opened, [#37](https://github.com/sans-creator/node-express-boilerplate/pull/37) (S4684 mass assignment) and
  [#38](https://github.com/sans-creator/node-express-boilerplate/pull/38) (S5122 CORS). Sonar kept reporting all 3 `jssecurity:S5147`
  NoSQL-injection issues after 2 Tirion attempts each, so none of those 3 reached GitHub.
- Run 15, with Sonar's data flows (source to sink) in the prompt: all 3 NoSQL-injection fixes passed the staging scan,
  [#39](https://github.com/sans-creator/node-express-boilerplate/pull/39),
  [#40](https://github.com/sans-creator/node-express-boilerplate/pull/40) and
  [#41](https://github.com/sans-creator/node-express-boilerplate/pull/41), plus S5332 cleartext SMTP in
  [#42](https://github.com/sans-creator/node-express-boilerplate/pull/42). 4 fixes in run 15, and 6 janitor PRs in total with #37 and #38.
- Fixes that change runtime behaviour (the CORS allowlist, TLS-only SMTP) get a `needs-human` label at the top of the PR.
- The 5th issue stopped cleanly: Tirion reported a quota limit (`rate-limited`), the janitor stopped for the night, no crash.
- Run 16, a second unattended 6h15m run (11:37 to 17:52 UTC on 19 Dec): the longest gap between two events was
  5 minutes, with 75 heartbeats, 12 patrol cycles and 0 restarts. The janitor fixed 3 more issues:
  [#43](https://github.com/sans-creator/node-express-boilerplate/pull/43) (S9383),
  [#44](https://github.com/sans-creator/node-express-boilerplate/pull/44) (S6959) and
  [#45](https://github.com/sans-creator/node-express-boilerplate/pull/45) (S7773, 4 issues in one file).
  Every one of the fork's 12 open Sonar issues now has a verified fix PR (#37 to #45). The other 11 patrol
  cycles found nothing new to do, and all 39 packages were left alone: 35 already had an open PR, 3 hit
  peer-dependency conflicts and 1 was a deprecated release.

### Merge train

Night Shift leaves one PR per package, and every one changes the lockfile, so plain git merges always
conflict. The merge train (`src/agents/train.ts`) combines them into one PR. It runs once at the end of the
night, just before `job_finished` (unless `MERGE_TRAIN=off`), and `pnpm train` runs it on its own.

**Merge train result (21 Dec, 22:25 to 22:57 UTC, on the fork):** train PR
[#50](https://github.com/sans-creator/node-express-boilerplate/pull/50) combines 10 PRs (5 left out for conflicts,
2 superseded, 28 held back by the Sonar bisection). npm audit went from 174 to 122 (critical 9 -> 6, high 74 -> 50),
and the SonarCloud check on the PR passed. Raw data: [runs/2026-12-21-merge-train](runs/2026-12-21-merge-train/).

- Takes the open `nightshift/*` PRs on the base branch whose checks are green. The train's own PR is never
  included. When two of them bump the same package, the one with the higher target version stays and the
  other is marked `superseded by #N` before anything is merged (equal targets: the PR that changes more
  packages, then the newer PR). A superseded PR is not counted as a conflict; it gets its own section in
  the train PR and its own `outcome: "superseded"` on the `train_item_excluded` event.
- Order: test-tooling upgrades first (`jest`, `jest-*`, `@jest/*`, `ts-jest`, `vitest`, `mocha`, ... and any
  PR that changes a `jest.config.*`, `jest.setup.*` or similar test config file), so the later PRs build on
  the new test config and conflict less. Then security, then patch, minor and major, then by PR number.
- The base branch must pass lint and tests first, and its audit is recorded.
- Adds the PRs one at a time on `nightshift/merge-train-<date>`. For each PR, its non-lockfile changes are
  applied with `git apply --3way`, its dependency specs are set in `package.json`, and the lockfile is
  regenerated (lockfile-only install, then a clean install). Lint and tests must pass. If they do not,
  Tirion gets one try (at most `MERGE_TRAIN_MAX_TIRION` (default 3) minus one per train: the last call is
  kept for coverage tests) under the usual guard rails:
  no test edits, no suppressions, no dependency edits, lockfile integrity. If Tirion cannot fix it, the PR
  is left out and the train resets to its previous commit. The exact reason is recorded: `conflict with
  #12 in src/x.js`, `tests fail: orders › totals`, or `lint fails: rule no-unused-vars`.
- At the end: a lockfile integrity check and a staging Sonar scan against the baseline (no metric may get
  worse). If SonarQube refuses the train:
  - when coverage is the only reason, Tirion gets the reserved call (counted in `MERGE_TRAIN_MAX_TIRION`) to add
    real tests on the train branch, in new test files only (no source or existing-test edits, no ignore
    comments, checks must pass), to bring coverage back within `COVERAGE_TOLERANCE_PCT`. Then it rescans.
  - if it is still refused, or refused for any other reason, the train bisects: it holds back the most
    recently added half of the PRs (`held back: Sonar (<reason>)`), resets to the last PR still kept, and
    rescans. It repeats this up to `MERGE_TRAIN_MAX_SCANS` scans in total (default 4) and within the time box.
  The PR is opened for the largest prefix that passes, with the held-back PRs and their Sonar reason in it.
- The audit always runs again on the branch scanned last, also when SonarQube refuses it. `train_done` and
  the PR body say `vulnerabilities before -> after: npm audit B -> A (critical ..., high ..., moderate ...,
  low ...); Sonar b -> a`. The PR is opened, or updated, as
  `merge train: N PRs, vulnerabilities B -> A (critical b -> a)`. Night Shift never merges or closes a PR
  and never pushes the base branch.
- `data/train.json` is saved after each PR and after each step of the Sonar stage (scan results, the
  coverage call before it is made, each hold-back), so a kill -9 resumes without redoing a PR, without
  asking Tirion twice, and mid-bisect from the last saved step. The train stops adding PRs, and stops
  rescanning, `MERGE_TRAIN_MAX_MINUTES` (default 120) after the later of the window's end and its own start.

## Earlier runs on the fixture target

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
          MERGE_TRAIN  MERGE_TRAIN_MAX_TIRION  MERGE_TRAIN_MAX_MINUTES  MERGE_TRAIN_MAX_SCANS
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
pnpm train                          # build (or resume) the merge train now, then refresh summary.json
pnpm build:web                      # static Morning Report into web/out
```

## Trust model

Guards that exist in the code today, and where:

- **Staging Sonar scan before any PR.** The gatekeeper scans the candidate into a staging project and compares it with main; only an accepted candidate is pushed and gets a PR, otherwise it is rolled back ([`gatekeeper.ts`](src/agents/gatekeeper.ts), [`scanner.ts`](src/tools/scanner.ts)).
- **Test-weakening guard.** A Tirion change that touches test files is rejected, in upgrades ([`upgrader.ts`](src/agents/upgrader.ts), [`test-guard.ts`](src/agents/test-guard.ts)) and in the Sonar janitor ([`janitor.ts`](src/agents/janitor.ts)).
- **No NOSONAR / eslint-disable.** Tirion's prompt forbids them ([`tirion.ts`](src/tools/tirion.ts)). The janitor also rejects any fix that adds either marker ([`janitor.ts`](src/agents/janitor.ts)). In the upgrade path there is no marker check in code; the staging Sonar scan is what catches regressions.
- **Lockfile integrity.** Before a commit, only the run's lockfile may change, the upgrade must still be what the lockfile resolves, and the lockfile must satisfy `package.json` ([`integrity.ts`](src/agents/integrity.ts), [`lockfile.ts`](src/tools/lockfile.ts)).
- **Deprecated-release skip.** A deprecated target version, or a package known to be replaced, is never attempted and becomes a needs-you item ([`deprecation.ts`](src/agents/deprecation.ts)).
- **Secrets stay out of child processes, prompts and events.** `SONAR_TOKEN` and `OMEGA_STORE_KEY` are removed from every child's environment ([`exec.ts`](src/tools/exec.ts)); prompts and PR text are redacted ([`context.ts`](src/agents/context.ts)); every event string is scrubbed before it is written ([`reporter.ts`](src/agents/reporter.ts), [`util.ts`](src/tools/util.ts)).
- **`data/` is 0700, its files 0600.** ([`private.ts`](src/state/private.ts))
- **Nothing merges itself.** The code only pushes `nightshift/*` branches (with `--force-with-lease`) and opens or looks up PRs ([`git.ts`](src/tools/git.ts), [`gh.ts`](src/tools/gh.ts)); it has no merge call.
- **Fork ruleset `master-quality-gate`** (GitHub setting, not code in this repo): the fork only accepts merges through a PR with the `sonar` check passing. See the [rules page](https://github.com/sans-creator/node-express-boilerplate/rules).

## Honest limits

- Two targets so far: a purpose-built fixture (orders-api) and one fork of a public starter. Neither is a random production repo.
- The staging-project scan is a workaround for the Free plan. It scans one candidate at a time and
  adds minutes per package.
- In the upgrade path, the Sonar to Tirion feedback loop is unit-tested but no archived upgrade run contains `sonar_feedback_started`. The janitor has its own feedback retry, which ran in runs 14 and 15.
- Costs are Tirion-reported estimates, not a bill.
- The `orphan_killed` event was added after run 7, so the archived run 7 shows the kill only in its log.

## How it was built

Tirion wrote the code, following [`SPEC.md`](SPEC.md) and the prompts in
[`TIRION_PROMPTS.md`](TIRION_PROMPTS.md). Claude Code was used as a coach (planning, prompt writing, reviewing diffs) and for
infrastructure and setup work such as running the real tests and runs. It wrote no code in this repository.
