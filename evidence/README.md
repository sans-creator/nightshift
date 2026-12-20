# Evidence: raw logs of the 6-hour runs

Each folder is one unattended run of Dependency Night Shift against
[sans-creator/node-express-boilerplate](https://github.com/sans-creator/node-express-boilerplate).
`events.jsonl` is the run's event log, copied byte-for-byte except that absolute local paths (`/root/...`)
were replaced with `<path>`; no timestamp or message was edited. `summary.json` is the Reporter's output for the run
(the overnight one is the file the run itself wrote, the janitor one was generated with `pnpm report -- --data <copy of the run dir>`).
The journal, state and run store files are not published. Both files were checked with the repo's `scrubSecrets` and for
tokens, `mongodb://`, emails and `/root/.secrets` before commit.

## Recompute duration and max gap yourself

```sh
jq -rs '[.[].ts|fromdateiso8601] as $t | {durationSec: ($t[-1]-$t[0]), maxGapSec: ([range(1;$t|length)|$t[.]-$t[.-1]]|max)}' evidence/2026-12-18-overnight/events.jsonl
```

Or with node: `node -e 'const t=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(l=>Date.parse(JSON.parse(l).ts));console.log({durationMs:t.at(-1)-t[0],maxGapMs:Math.max(...t.slice(1).map((x,i)=>x-t[i]))})' evidence/2026-12-18-overnight/events.jsonl`

`pnpm test` (`src/evidence.test.ts`) recomputes every number below from the committed files and fails if this README drifts.
(jq's timestamps are second-resolution, so its numbers can differ from the millisecond values below by under a second.)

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
