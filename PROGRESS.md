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
- [ ] Target repo created (purpose-built fixture, see Notes)
- [x] Starred future-agi/omega and tirioncode/tirion

## Build (see TIRION_PROMPTS.md)
- [x] 1 Scaffold — CI green on main, quality gate OK, coverage 100%, 0 bugs/vulns/smells
- [ ] 2 npm/git tools
- [ ] 3 tirion tool
- [ ] 4 sonar tool
- [ ] 5 events/state
- [ ] 6 Omega crew, 1 package e2e
- [ ] 7 pull-the-plug
- [ ] 8 full queue + heartbeat + budget + PRs
- [ ] 9 first 6h run
- [ ] 10 Morning Report
- [ ] 11 final 6h run

## Submission (by 21 Dec 3 PM)
- [ ] README  - [ ] Sonar link  - [ ] run log  - [ ] video  - [ ] feedback form  - [ ] X + LinkedIn posts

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

## Notes / blockers
- Tirion Desktop GUI deps installed (libxkbcommon-x11-0, libasound2t64) for demo video.
