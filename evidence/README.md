# Evidence: raw logs of the 6-hour runs

Each folder is one unattended run of Dependency Night Shift against
[sans-creator/node-express-boilerplate](https://github.com/sans-creator/node-express-boilerplate).
`events.jsonl` is the run's event log, copied byte-for-byte except that absolute local paths (`/root/...`)
were replaced with `<path>`; no timestamp or message was edited. `summary.json` is the Reporter's output for the run
(the overnight one is the file the run itself wrote, the janitor and merge train ones were generated with `pnpm report -- --data <copy of the run dir>`).
The journal, state and run store files are not published. Both files were checked with the repo's `scrubSecrets` and for
tokens, `mongodb://`, emails and `/root/.secrets` before commit.

## Recompute duration and max gap yourself

```sh
jq -rs '[.[].ts|sub("\\.[0-9]+Z$";"Z")|fromdateiso8601] as $t | ($t[-1]-$t[0]) as $d | ([range(1;$t|length)|$t[.]-$t[.-1]]|max) as $g | {durationSec: $d, duration: "\($d/3600|floor)h\($d%3600/60|floor)m", maxGapSec: $g, maxGap: "\($g/60|floor)m\($g%60)s"}' evidence/2026-12-18-overnight/events.jsonl
```

Or with node: `node -e 'const t=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(l=>Date.parse(JSON.parse(l).ts));console.log({durationMs:t.at(-1)-t[0],maxGapMs:Math.max(...t.slice(1).map((x,i)=>x-t[i]))})' evidence/2026-12-18-overnight/events.jsonl`

`pnpm test` (`src/evidence.test.ts`) recomputes every number below from the committed files and fails if this README drifts.
(`fromdateiso8601` only accepts whole seconds, so the command first strips the milliseconds from each `ts`; its numbers can
therefore differ from the millisecond values below by under a second.)

### 2026-12-18-overnight

Overnight run on the fork: 39 packages checked, 29 PRs opened (Scout, Upgrader, Tirion repair, Sonar gate, patrol).

- Start (UTC): 2026-12-18T17:07:36.913Z
- End (UTC): 2026-12-18T23:22:56.540Z
- Duration: 22519627 ms (6h 15m 19s)
- Longest gap between events: 300002 ms (5m 00s), the patrol heartbeat interval
- Total: 362 events

| event type | count |
|---|---|
| `job_started` | 1 |
| `queue_built` | 1 |
| `warning` | 26 |
| `item_started` | 39 |
| `item_skipped` | 5 |
| `installed` | 34 |
| `tests_passed` | 34 |
| `tirion_review_done` | 23 |
| `sonar_passed` | 29 |
| `pr_opened` | 29 |
| `heartbeat` | 75 |
| `tests_failed` | 14 |
| `tirion_fix_started` | 13 |
| `tirion_fix_done` | 12 |
| `item_failed` | 5 |
| `tirion_unavailable` | 1 |
| `patrol_cycle_started` | 10 |
| `patrol_cycle_done` | 10 |
| `job_finished` | 1 |

### 2026-12-19-janitor

Day run with the Sonar janitor: 39 packages already up to date or skipped, Tirion fixed 3 Sonar issues on the target (PRs #43 to #45).

- Start (UTC): 2026-12-19T11:37:32.991Z
- End (UTC): 2026-12-19T17:52:50.065Z
- Duration: 22517074 ms (6h 15m 17s)
- Longest gap between events: 300001 ms (5m 00s), the patrol heartbeat interval
- Total: 186 events

| event type | count |
|---|---|
| `job_started` | 1 |
| `queue_built` | 1 |
| `item_started` | 39 |
| `item_skipped` | 39 |
| `heartbeat` | 75 |
| `patrol_cycle_started` | 12 |
| `janitor_issue_started` | 3 |
| `janitor_issue_fixed` | 3 |
| `patrol_cycle_done` | 12 |
| `job_finished` | 1 |

## Merge train

This is not a 6-hour run. The improved merge train (`pnpm train`) ran on the fork and combined the open green
Night Shift PRs into one train PR, [#50](https://github.com/sans-creator/node-express-boilerplate/pull/50).
The folder holds `events.jsonl`, `run.log`, `train.json` (the train's saved state) and `diagnoses.json` (the data
dir's Tirion diagnosis cache, last written on 19 Dec, before this run). They are copied byte-for-byte; these files
contain no local paths, so nothing was replaced. `summary.json` was generated with `pnpm report -- --data <copy of the run dir>`.
State files are not published, so the copy got a minimal `state.json`:
`{"runId":"night-2026-12-21","startedAt":"2026-12-21T22:25:22.472Z","status":"finished","items":[]}` (runId and
startedAt from `train.json`, no queue items). `src/evidence.test.ts` recomputes every value below from the committed files.

```sh
jq -c 'select(.type=="train_done") | {included, excluded, superseded, heldBack, prUrl, auditBefore, auditAfter}' evidence/2026-12-21-merge-train/events.jsonl
jq -c '[.entries[].status] | group_by(.) | map({(.[0]): length}) | add' evidence/2026-12-21-merge-train/train.json   # added 10, excluded 5, held 28, superseded 2
```

Or with node: `node -e 'const e=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse).find(x=>x.type==="train_done");console.log(e.included,e.excluded,e.superseded,e.heldBack,e.prUrl,e.auditBefore,e.auditAfter)' evidence/2026-12-21-merge-train/events.jsonl`

Duration and max gap: the commands above with `evidence/2026-12-21-merge-train/events.jsonl`.

### 2026-12-21-merge-train

The train started from 45 open Night Shift PRs. It included 10 and opened PR #50. 5 were left out for conflicts,
2 were superseded (#26 by #49, #35 by #48) and 28 were held back by the Sonar bisection
(`held back: Sonar (sonar: coverage 82.7 -> 81)`). The SonarCloud check on PR #50 passed; that check is on GitHub, not in these files.

| outcome | PRs |
|---|---|
| included | 10 |
| left out (conflict) | 5 |
| superseded | 2 |
| held back: Sonar | 28 |

| npm audit | before | after |
|---|---|---|
| critical | 9 | 6 |
| high | 74 | 50 |
| moderate | 73 | 56 |
| low | 18 | 10 |
| total | 174 | 122 |

- Start (UTC): 2026-12-21T22:25:24.409Z
- End (UTC): 2026-12-21T22:57:45.079Z
- Duration: 1940670 ms (32m 20s)
- Longest gap between events: 100158 ms (1m 40s), the last Sonar rescan, audit and PR update before `train_done`
- Total: 77 events

| event type | count |
|---|---|
| `train_started` | 1 |
| `train_item_excluded` | 35 |
| `train_item_added` | 38 |
| `warning` | 2 |
| `train_done` | 1 |

`train_item_added` counts 38 because the 28 held-back PRs were added first and held back afterwards. The last
decision per PR wins, so 10 + 35 = 45 PRs. All 3 of the train's Tirion calls went to conflicts (#18, #19, #20).
The coverage-tests call was never made (the two `warning` events), so the bisection held back PRs instead,
including the janitor's Sonar-fix PRs. The fix that came after this run keeps the train's last Tirion call for coverage tests.

## Crash recovery

These three runs are short crash drills, not 6-hour runs. They ran against the **fixture repo `sans-creator/orders-api`, not the fork**
(14 queue items). Each folder holds `events.jsonl` and `run.log`, copied byte-for-byte (these files contain no local paths, so nothing was replaced).
`run.log` is the process's startup output and carries no timestamps. The exact instant of each `kill -9` is not logged either:
the kill happened after the last event before the gap and before the `resumed` event, and the table gives both bounds.
`src/evidence.test.ts` recomputes every value below from the committed files.

| folder | last event before the crash | `resumed` event | Tirion session before and after |
|---|---|---|---|
| `2026-12-18-pull-the-plug` | 2026-12-18T11:21:48.601Z (`tirion_fix_started`) | 2026-12-18T11:22:46.184Z | `ns-night-2026-12-18-b0570709-glob-8.1.0-15.0.8` (`tirion_fix_started`), same id in `tirion_session_resumed` at 2026-12-18T11:23:25.541Z |
| `2026-12-18-orphan-reaped` | 2026-12-18T11:32:27.659Z (`tirion_fix_started`) | 2026-12-18T11:32:54.160Z | `ns-night-2026-12-18-651f29d3-glob-8.1.0-15.0.8` (`tirion_fix_started`), same id in `tirion_session_resumed` at 2026-12-18T11:33:49.632Z |
| `2026-12-18-window-crash` | 2026-12-18T13:40:52.088Z (`patrol_cycle_done`, cycle 1) | 2026-12-18T13:41:17.691Z | none open: the only session, `ns-night-2026-12-18-04c95069-glob-8.1.0-15.0.8`, had finished at 13:37:46Z, before the crash |

### 2026-12-18-pull-the-plug

`kill -9` while Tirion was fixing the `glob` upgrade (item 11/14). On restart the run resumed item 11 and continued the same Tirion session.

```sh
grep '"resumed"' evidence/2026-12-18-pull-the-plug/events.jsonl   # "Resuming from item 11/14: ... 1 with a resumable Tirion session ..."
grep -E '"tirion_fix_started"|"tirion_session_resumed"' evidence/2026-12-18-pull-the-plug/events.jsonl   # same sessionId twice
cat evidence/2026-12-18-pull-the-plug/run.log   # "previous run (pid 158966) is gone; treating it as crashed and recovering"
```

### 2026-12-18-orphan-reaped

`kill -9` while the Tirion child process was running. On restart the orphaned child process group was killed before the run resumed.

```sh
grep 'orphaned' evidence/2026-12-18-orphan-reaped/run.log   # "killing orphaned child process group 165563 left by the crashed run"
grep '"resumed"' evidence/2026-12-18-orphan-reaped/events.jsonl
grep -E '"tirion_fix_started"|"tirion_session_resumed"' evidence/2026-12-18-orphan-reaped/events.jsonl   # same sessionId twice
```

### 2026-12-18-window-crash

`kill -9` during the patrol wait of the night window (after cycle 1). The restarted run did not redo cycle 1 and waited for the next cycle.

```sh
grep '"resumed"' evidence/2026-12-18-window-crash/events.jsonl   # "Resumed after a crash during the patrol wait: next cycle 2 at 13:43:52 UTC, window ends 13:44:44 UTC"
grep '"patrol_cycle_started"' evidence/2026-12-18-window-crash/events.jsonl   # cycle 2 starts at 13:43:52.118Z
```
