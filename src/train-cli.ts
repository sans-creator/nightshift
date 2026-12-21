import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { realTools, type RunContext, type Tools } from "./agents/context.js";
import { generateSummary } from "./agents/summary-file.js";
import { runMergeTrain } from "./agents/train.js";
import { loadConfig, type Config } from "./config.js";
import { DATA_DIR, resolveBaseBranch } from "./index.js";
import { secureDataDir } from "./state/private.js";
import { readState, type RunState } from "./state/state.js";
import { acquireRunLock } from "./tools/lifecycle.js";
import { errorMessage } from "./tools/util.js";

export interface TrainCliOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  now?: () => Date;
  tools?: Tools;
  log?: (message: string) => void;
}

/**
 * The train belongs to the latest night in `dataDir` (its events land in that night's log and
 * summary); with no night on disk it gets its own id. The night's state is only read, never saved.
 */
export async function trainContext(config: Config, dataDir: string, now: () => Date, tools: Tools): Promise<RunContext> {
  const saved = await readState(dataDir);
  const runId = saved?.runId ?? `night-${now().toISOString().slice(0, 10)}`;
  const state: RunState = saved ?? { runId, startedAt: now().toISOString(), status: "finished", items: [] };
  return {
    config,
    runId,
    baseBranch: await resolveBaseBranch(config, tools),
    dataDir,
    eventsPath: join(dataDir, "events.jsonl"),
    tools,
    sonar: { token: config.SONAR_TOKEN },
    now,
    holder: { state },
    flags: { tirionDisabled: false, ready: false },
  };
}

/** `pnpm train`: builds (or resumes) the merge train now, whatever MERGE_TRAIN says, then refreshes summary.json. */
export async function run(options: TrainCliOptions = {}): Promise<number> {
  const { dataDir = DATA_DIR, log = (message: string) => console.error(message) } = options;
  const config = loadConfig(options.env);
  const lock = acquireRunLock(dataDir, log);
  if (!lock.ok) {
    log(`another nightshift run is active (pid ${lock.pid})`);
    return 1;
  }
  try {
    await secureDataDir(dataDir);
    const ctx = await trainContext(config, dataDir, options.now ?? (() => new Date()), options.tools ?? realTools);
    const outcome = await runMergeTrain(ctx, { restart: true });
    log(outcome.message);
    if ((await readState(dataDir)) !== undefined) {
      log(`wrote ${await generateSummary(dataDir, config.HEARTBEAT_INTERVAL_SEC, config.TARGET_REPO_SLUG)}`);
    }
    return 0;
  } catch (error) {
    log(errorMessage(error));
    return 1;
  } finally {
    lock.release();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run();
}
