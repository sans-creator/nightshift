# Progress

## Setup
- [x] Node 22.24.0, pnpm 12.29.0, gh 2.46.0 (WSL2 Ubuntu 26.04, user root)
- [x] Claude Code 2.1.351 installed + signed in (Claude Pro)
- [x] Tirion 0.5.0.983 connected — claude-sonnet-5-5 on claude-plan, effort medium, access Auto.
      Headless verified: exit_code 0, final_text ok, cost fully subscription-covered.
- [~] Omega 1.4.2 installed — `omega setup` PENDING
- [x] Public GitHub repo: https://github.com/sans-creator/nightshift (spec files pushed)
- [x] SonarQube Cloud: org sans-creator, project sans-creator_nightshift, CI-based analysis
- [~] Vortex NOT available on the Free plan (org AI capabilities only offers the paid Hunter Agent).
      Dropped. Region note: sonarcloud.io is `--cloud eu`, not `us`.
- [x] Target repo: https://github.com/sans-creator/orders-api  (/root/orders-api)
      CommonJS + npm + jest (deliberate: ESM would make the chalk/node-fetch breakages
      disappear, and npm exercises our lockfile detection). Baseline GREEN: 7 suites,
      19 tests. 14 outdated. All versions pinned exact.
      EMPIRICALLY VERIFIED that each Group B upgrade really breaks the suite:
        chalk 4.1.2 -> 6.x   suites fail to load (ESM)
        uuid  8.3.2 -> 14.x  suites fail to load (default export gone)
        axios 0.27.2 -> 1.x  ONE test fails on behaviour - the best demo case
        glob  8.1.0 -> 15.x  TypeError: actual is not a function (callback API gone)
      Each Group B dep is imported in exactly one file: logger.js, ids.js,
      paymentClient.js, fixtures.js - so each fix stays confined to one file.
      Group C (human-only): express 4.18.2, eslint 8.30.0.
      Queue order for the night: clean bumps, then chalk, uuid, axios, glob, then skips.
- [x] Starred future-agi/omega and tirioncode/tirion

## Build (see TIRION_PROMPTS.md)
- [x] 1 Scaffold — CI green on main, quality gate OK, coverage 100%, 0 bugs/vulns/smells
- [x] 2 npm/git tools (+ exec.ts, lifecycle.ts)
- [x] 3 tirion tool — caller-assigned resumable sessions
- [ ] 4 sonar tool
- [x] 5 events/state — Tirion session continuity persisted
- [x] 6 Omega crew, 1 package e2e (code + tests; NOT yet run against the real target)
      Omega journal is REAL: file-backed journal under data/, executionId = runId.
      Proven by a real-runtime test (fails if the journal option is removed): after a
      mid-upgrader crash, a fresh app skips scout and re-runs upgrader.
      releaseInDoubtSteps() drops journal entries for unfinished steps so they re-run;
      relies on steps being idempotent (state.ts guarantees it).
      Pending: TRIAGE agent (one real reasoning agent via Groq + Omega budget).
- [ ] 7 pull-the-plug
- [ ] 8 full queue + heartbeat + budget + PRs
- [ ] 9 first 6h run
- [ ] 10 Morning Report
- [ ] 11 final 6h run

## Submission (by 21 Dec 3 PM)
- [ ] README  - [ ] Sonar link  - [ ] run log  - [ ] video  - [ ] feedback form  - [ ] X + LinkedIn posts

## Real runs (18 Dec) - archived under /root/nightshift-runs/
- Run 1 (cors): upgrader ran a "build" script the target does not have, treated
  "Missing script" as a test failure, called Tirion twice; Tirion correctly said
  "nothing is broken", we ignored it and reported a FALSE reason. Fixed in 45e821f
  (failure classifier, scripts-that-exist only, act on Tirion's no-change diagnosis).
- Run 2 (dayjs): clean path PROVEN - install, tests pass, no Tirion call; heartbeats
  every 5 min; remote branch deleted on rollback; target left clean on main.
  BLOCKER: Gatekeeper waited 19 min for a branch gate that never came.

## Runs 3-6 (18 Dec)
- Run 3: first real PR (cors, orders-api#1) via staging-scan gatekeeper.
- Run 4: full queue, 12 PRs, 4 Tirion repairs; Sonar rejected Tirion's glob fix
  (bugs 0->1). Review found 3 bad PRs (eslint lint broken, chalk/uuid dead deps, a deleted
  test) -> closed #6 #9 #13, added lint verify, test guard, dead-dep pruning, no silent drops.
- Run 5: 9 honest "PR already open" skips; chalk -> "remove unused chalk" (#14), eslint flat
  config (#15), uuid jest shim without touching tests (#16); glob -> Tirion refused to edit
  an obsolete test (honest skip). Found same-day session-id collision -> per-run instanceId.
  25 min with no heartbeat = laptop slept: disable sleep on AC before the overnight run.
- Run 6 PULL-THE-PLUG (PROVEN): kill -9 of the process group mid-Tirion on glob. Restart ->
  "Resuming from item 11/14 ... 1 with a resumable Tirion session" -> tirion_session_resumed
  with the SAME id ns-night-2026-12-18-b0570709-glob-8.1.0-15.0.8 -> finished, target on main.
  Gap: the Tirion child survives the parent's death (own process group) -> orphan.

## 18 Dec afternoon
- Hackathon rules read (deadline 23 Dec 11:59 PM IST; 6h unattended log; LICENSE; video;
  feedback form). Night window + patrol + Tirion review of every passing upgrade added.
- Window test (0.2h, kill -9 during patrol wait): end time kept, no cycle repeated,
  `resumed` event with message, process exits right after job_finished, glob diagnosis
  remembered in data/diagnoses.json (keep this file across nights; do not archive it).
- Sonar gate FAILED on main at 58ba6c2: 6x S8786 (ReDoS-prone regex), 1x S2871 -> Tirion fixing.
- Second target: fork sans-creator/node-express-boilerplate at /root/express-boilerplate
  (39 outdated, 26 major). MongoDB 8.0.40 local: bindIp 127.0.0.1, auth on, least-privilege
  user scoped to node-boilerplate-test; creds in /root/.secrets/mongodb.env (600, no repo).
  Fork .env (600, gitignored). 113 tests green with npm. Fork main lint FAILS (7 prettier
  errors in src/middlewares/auth.js) -> must be green before a night. Husky pre-commit runs
  `yarn lint-staged`. Sonar: project auto-imported (Automatic Analysis turned OFF),
  staging project created, SONAR_TOKEN secret set on the fork.

## SonarQube Cloud FREE PLAN LIMIT (verified 18 Dec)
- Non-main branch data is refused: "Organization is not allowed to access data from
  non main branches." Branches are scanned (CE task SUCCESS) but project_branches shows
  analysisDate None and the branch gate/analyses endpoints are blocked. PRs likewise.
- Workaround (free, verified): staging project sans-creator_orders-api-staging.
  Gatekeeper scans the candidate locally as the staging project's MAIN with
  `npx --yes @sonar/scan` (~113s first run incl. JRE download), waits on the CE task id
  the scanner prints, then compares staging measures with orders-api main (baseline).
  Control experiment: identical code -> identical measures (cov 88.4, 0/0/0, ratings 1.0).
- Staging gate is NONE (no new-code period) -> decide on measures, not the gate.
- Scan BEFORE push: a rejected candidate never reaches GitHub.

## Verified CLI facts (17 Dec, read from the installed CLI — do not re-derive)
- `tirion --session-id <ID>` lets the CALLER assign a session id; `--resume-existing`
  reopens it. Id: letters/digits/._- , max 128, must not start with `sess_`.
  This is the core of our differentiator: Omega persists the id BEFORE the call, so a
  crash mid-fix still resumes the same Tirion session instead of redoing the work.
- `--prompt-permission-mode fail-on-ask` would ABORT the run the moment anything needs
  approval -> every fix fails unattended. SPEC is wrong here. We use the default
  `allow-and-record`, which also prints each approved action as a `permission:` line:
  that is our overnight audit trail.
- Network is refused unless `--allow-network` is passed. We pass
  `--allow-network=registry.npmjs.org` and nothing wider.
- `--cd <DIR>` sets the working directory; `--format result-json` prints a human
  preamble line BEFORE the JSON object, so the object must be extracted, not parsed whole.
- exit_classification values seen in the binary: success, failed, timeout, interrupted,
  canceled, denied, refused, budget. Exit codes are NOT documented anywhere; do not
  classify on them. Rate-limit shape is still unobserved -> patterns are in one table
  (TIRION_FAILURE_PATTERNS) and unrecognised failures return reason "unknown" with raw.
- Measured baseline: a trivial headless call = 17,425 input tokens, 1m16s, and provider
  streams drop often (5 reconnects observed twice in one evening). Retries must reuse
  --resume-existing or the model redoes the work and the 5h allowance is burned.

## Verified Omega API facts (17 Dec, read from @future-agi/omega-core 1.5.0 .d.ts)
CORRECTION: `createOmega` and `agent()` DO exist (pnpm installed omega-core 1.4.2; my
1.5.0 grep for `declare function` missed them). Also available:
- `runAgent(agentLike: OmegaAgent | DefineAgentOptions, input, options?)`; an agent's
  `model` must equal the provider's `id` - that is how the runtime finds the provider.
- `defineCrew({ app: OmegaApp, tasks: CrewTask[] })`; 1..32 tasks, run in order.
- `crew.kickoff(options)` takes `executionId`: "the caller's durable identity for this
  kickoff: the same value on a retry or restart of it". Set it to our runId.
- `new DurableRunController({ runtime, store, trace?, heartbeatIntervalMs?, ... })`
  `.submit(agent: AgentSpec, input: RunInput, options?)`
- `new DurableRunWorker({ controller, workerId?, pollIntervalMs?, idleTimeoutMs?,
  maxRuns?, recoverStaleAfterMs? })` then `.run()`
- `new FileDurableRunStore(filePath)` - a FILE path, not a directory. SPEC says
  `data/runs`; it must be `data/runs.jsonl`.

THREE TRAPS, each of which silently breaks a hackathon requirement:
1. "With neither idleTimeoutMs nor maxRuns, run() stops (idle) the first time the
   queue is empty." Our queue drains in ~90 min, so the worker would exit and the
   "6 hours unattended" requirement would fail. idleTimeoutMs must cover the night.
2. The controller's default store is InMemoryDurableRunStore, "which a restart loses".
   Without an explicit FileDurableRunStore the pull-the-plug demo quietly restarts
   from scratch while appearing to work.
3. runId must be deterministic (e.g. night-2026-12-19). loadOrCreate() discards state
   when runId differs, and executionId must match across restarts.

## Environment notes
- Everything runs in WSL2 Ubuntu 26.04 as root. Launch with `wsl -d Ubuntu` from PowerShell
  (the Start-menu Ubuntu icon re-ran the OOBE wizard; disabled in /etc/wsl-distribution.conf).
- Work only under /root/* — /mnt/c is 5-10x slower for node_modules and git.
- `xdg-open` shim at /usr/local/bin/xdg-open opens the Windows browser from WSL.
- Tirion must be started from a project folder, not /root, or Claude-plan auth refuses.

## Decisions
- Target repo: purpose-built fixture, NOT an OSS fork. Reason: the demo depends on a
  guaranteed "test broke -> Tirion fixed it" moment; a real repo may bump cleanly or be
  red at baseline. To be built by Tirion (extra recordable Tirion usage).
- Tirion runs on the Claude Pro subscription via Claude Code, not an API key.
  Claude usage credits are OFF ($0 balance) -> hitting the plan limit BLOCKS, never bills.
- Zero additional spend is a hard constraint. Omega must use a free-tier provider
  (Groq free tier preferred, Gemini AI Studio as backup). No paid API keys anywhere.
- Agents are deterministic code, not LLM calls. Scout/Upgrader/Gatekeeper/Reporter are
  plain TypeScript over npm/git/sonar/gh. Omega's value here is durable orchestration
  (DurableRunController, FileDurableRunStore, resume, budget caps), not token spend.
  Tirion does all code editing. Keeps cost ~0, avoids rate limits, and makes every step
  deterministic -- which is what the 6h unattended run and pull-the-plug demo need.

## Spec gaps to close before Day 2
1. TARGET_REPO_PATH + TARGET_REPO_SLUG undefined in SPEC. PRs need a repo we can push to.
2. TWO SonarQube projects needed (ours = hackathon gate; target = Gatekeeper's gate).
   `sonar.ts` must take projectKey as a parameter, not read one env var.
3. npm vs pnpm in the target: detect the lockfile, don't assume.
4. `restartAttempts` must be persisted per item in state.json (max 2) or a crash-looping
   package eats the whole 6h run.
5. Claude Pro rate limits: a rate-limited Tirion call must emit `tirion_unavailable` and
   skip the package, never crash. Queue clean bumps first. Add MAX_TIRION_CALLS_PER_RUN.
6. Measured Tirion cost/latency baseline (17 Dec): a trivial headless call = 17,425 input
   tokens and 1m16s. Real fix calls will be 3-6 min. Budget ~10-15 min per package end to
   end, so a 6h run realistically covers 20-25 packages. Size the target repo accordingly.
7. `/config vortex` no longer exists — it is `tirion vortex setup` (needs Sonar org + token).

## Open design points
- CI does not fail when the Sonar quality gate fails (sonar.qualitygate.wait unset).
  Set it to true in nightshift so "gate green on main" is enforced, not just observed.
- Overnight model pinning: `tirion --build-base-model` does NOT override [roles].build
  in user settings. Whatever Build model is set is what the overnight headless calls
  use. Keep it Sonnet; verify tirion.ts pins it before the first real night.
- runId MUST be deterministic (e.g. night-2026-12-19). loadOrCreate() discards state
  when runId differs, so a random id per start means resume NEVER happens and the
  pull-the-plug demo silently turns into a fresh run.
- acquireRunLock() and installSignalHandlers() exist but nothing calls them yet.
  index.ts must wire both, or orphan-process protection is dead code.
- Tirion's own `budget` classification and our MAX_TIRION_CALLS_PER_RUN both map to
  budget-exhausted. Split them: ours is known and local, Tirion's is external.

## 18-21 Dec: real runs, janitor, quality pass (coach notes)
Archives: /root/nightshift-runs/run11..run18. Public raw logs: evidence/ (byte-identical
except 11 lines where local paths became <path>; checked line by line).
- run 11 (18 Dec, 17:07-23:22 UTC, 6h15m, max gap 5 min): 39 packages, 29 PRs on the fork.
  Exposed: PR #23 committed yarn.lock (CI red) -> 11446a8 lockfile integrity; pruning removed
  eslint-plugin-security -> 2b107ee; "incomplete" unmapped; lockfile-based "from".
- runs 12-13: verify runs. mongoose 5->9 (#34), jest 30 (#33), nodemailer 10 (#35) green.
- run 14: first janitor run. Sonar REJECTED Tirion's 3 NoSQL-injection fixes (still reported).
  Root causes: dirty node_modules after a failed group install, no taint flows in prompt.
- run 15: with Sonar data flows -> all 3 S5147 fixed (#39-#41) + S4684 #37, S5122 #38,
  S5332 #42 (needs-human: behaviour change). 5th issue stopped cleanly on Claude quota.
- run 16 (19 Dec, 11:37-17:52 UTC, 6h15m, 0 restarts): janitor #43-#45; every one of the
  fork's 12 open Sonar issues now has a verified fix PR (#37-#45).
- Opus 5.5 quality pass (94840c2..a5b069c, 11 commits): pid reuse on crash recovery, secrets
  no longer inherited by child processes, idempotent rollback, serialised saves, shared helpers.
  Follow-ups: data/ 0700/0600, secret scrub on every event/prompt/PR, SPEC documents
  allow-and-record. Sonar gate caught S7727 (reduce(scrubSecret)) + S8786 regex -> d217b1f.
- runs 17-18: verify after the quality pass, end to end (compression -> PR #46).
- Flaky CI test (index.test "expected running to be finished") -> 50866c1, 30/30 local runs.
- Morning Report: one page per night from evidence/, Nights list, Sonar fixes in headline
  (401a1d5). Live: https://sans-creator.github.io/nightshift/
- Headless Tirion cannot push (sandbox network = npm registry only): coach checks the commit's
  files and pushes. Long silent shell commands drop the provider stream: keep them short.
- Open: video on 22 Dec morning (Tirion building, agents, pull-the-plug), feedback form,
  restore AC sleep after the hackathon (powercfg /change standby-timeout-ac 5).

## Notes / blockers
- Tirion Desktop GUI deps installed (libxkbcommon-x11-0, libasound2t64) for demo video.

## 21-22 Dec
- Security advisories (npm audit, critical-first, "security:" PRs), fork ruleset "master-quality-gate", README trust model.
- Dark dashboard Morning Report: all-nights band, bento tiles, heatmap, donut, lane timeline, nights index, mobile fixes.
- Merge train v2: superseded PRs, test-tooling first, Sonar recovery (Tirion coverage tests, bisect, MERGE_TRAIN_MAX_SCANS), auditAfter always, one Tirion call reserved for coverage.
- Real train on the fork: PR #50, 10 PRs, npm audit 174 -> 122 (critical 9 -> 6), SonarCloud check passed. Evidence: evidence/2026-12-21-merge-train.
- Next: video (22 Dec morning), feedback form, restore power settings after the hackathon.
