# Tirion build prompts (run in order, Build mode, Vortex on)

Record your screen for a few of these — the demo needs "Tirion building with SonarQube checks".

## Day 1 (17 Dec) — skeleton
1. "Read SPEC.md and AGENTS.md. Scaffold the repo layout from SPEC.md with pnpm, TypeScript strict, vitest,
   eslint, .env.example, .gitignore, sonar-project.properties and a GitHub Action that runs tests with coverage
   and SonarQube Cloud analysis on push to main. No agent logic yet."
2. "Implement src/tools/npm.ts, git.ts with timeouts and typed results, plus unit tests (mock child_process)."
3. "Implement src/tools/tirion.ts: run `tirion --prompt <p> --format result-json --prompt-permission-mode fail-on-ask --timeout <n>`
   in a given cwd, parse the JSON result, return {ok, summary, filesChanged, raw}. Add tests with a fake binary."

## Day 2 (18 Dec) — one package end-to-end + resume
4. "Implement src/tools/sonar.ts against SonarQube Cloud Web API: quality gate status for a branch/PR,
   new vulnerabilities count. Token from env. Tests with mocked fetch."
5. "Implement src/state/events.ts (append-only JSONL per SPEC event schema) and state.ts (item statuses in data/state.json)."
6. "Implement crew.ts and the four agents with Omega. Wire index.ts: submit a job with DurableRunController
   + FileDurableRunStore(data/runs) and run DurableRunWorker. Process ONE package end-to-end."
7. "Implement crash recovery per SPEC 'Pull-the-plug requirement'. Add a script `pnpm demo:plug` that starts a run,
   kills it after N seconds, restarts it, and shows the 'resumed' event."

## Day 3 (19 Dec) — full night
8. "Process the whole queue, add heartbeat events every 5 min, Omega USD budget cap, retry limits, PR creation via gh."
9. Start the first 6h+ run tonight on the target repo.

## Day 4 (20 Dec) — Morning Report
10. "Build the Next.js Morning Report in web/ reading data/events.jsonl and summary.json per SPEC. Use
    data/sample-events.jsonl for dev." (iterate heavily on design here)
11. Final 6h+ run tonight.
