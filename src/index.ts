import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
} from "@future-agi/omega-core";
import { buildCrew, JOURNAL_FILE, releaseInDoubtSteps, type Night as CrewParts } from "./agents/crew.js";
import { GIT_LIMITS, realTools, type RunContext, type Tools } from "./agents/context.js";
import { resumeMessage } from "./agents/patrol.js";
import { reapOrphans } from "./agents/orphans.js";
import { report } from "./agents/reporter.js";
import { loadConfig, type Config } from "./config.js";
import { secureDataDir } from "./state/private.js";
import { loadOrCreate, readState, recover, saveState } from "./state/state.js";
import { acquireRunLock, installSignalHandlers } from "./tools/lifecycle.js";

export const DATA_DIR = "data";

/** How often the worker polls, when a `running` run counts as crashed, and how often it heartbeats. */
export interface NightTiming {
  pollIntervalMs: number;
  staleRunMs: number;
  heartbeatMs: number;
}

export const NIGHT_TIMING: NightTiming = { pollIntervalMs: 2000, staleRunMs: 60_000, heartbeatMs: 15_000 };

export interface NightOptions {
  config: Config;
  dataDir?: string;
  now?: () => Date;
  tools?: Tools;
  /** Run ids are `<prefix>-<date>`; "night" unless set (the offline demo uses "demo"). */
  runPrefix?: string;
  timing?: NightTiming;
}

export interface NightProcess extends CrewParts {
  runId: string;
  ctx: RunContext;
  store: FileDurableRunStore;
  controller: DurableRunController;
  worker: DurableRunWorker;
}

/**
 * Deterministic: derived from the date, never random. A run that is still `running` on
 * disk keeps its id, so a restart after midnight still resumes the same night.
 */
export async function resolveRunId(dataDir: string, now: Date, prefix = "night"): Promise<string> {
  const saved = await readState(dataDir);
  if (saved?.status === "running") {
    return saved.runId;
  }
  return `${prefix}-${now.toISOString().slice(0, 10)}`;
}

/** TARGET_BASE_BRANCH, else the remote default branch; never a guess. */
export async function resolveBaseBranch(config: Config, tools: Tools, ): Promise<string> {
  if (config.TARGET_BASE_BRANCH !== undefined) {
    return config.TARGET_BASE_BRANCH;
  }
  const found = await tools.detectBaseBranch(config.TARGET_REPO_PATH, GIT_LIMITS);
  if (!found.ok) {
    throw new Error("could not detect the base branch from origin/HEAD; set TARGET_BASE_BRANCH");
  }
  return found.branch;
}

/** Wires state, Omega crew, a FILE-backed durable store and a worker that outlives the queue. */
export async function buildNight(options: NightOptions): Promise<NightProcess> {
  const { config, dataDir = DATA_DIR, timing = NIGHT_TIMING } = options;
  const now = options.now ?? (() => new Date());
  const runId = await resolveRunId(dataDir, now(), options.runPrefix);
  const state = await loadOrCreate(runId, dataDir, now());
  const baseBranch = await resolveBaseBranch(config, options.tools ?? realTools);
  const ctx: RunContext = {
    config,
    runId,
    baseBranch,
    dataDir,
    eventsPath: join(dataDir, "events.jsonl"),
    tools: options.tools ?? realTools,
    sonar: { token: config.SONAR_TOKEN },
    now,
    holder: { state },
    flags: { tirionDisabled: false, ready: false },
  };
  const parts = buildCrew(ctx);
  const store = new FileDurableRunStore(join(dataDir, "runs.jsonl"));
  const controller = new DurableRunController({
    runtime: parts.app.runtime,
    store,
    heartbeatIntervalMs: timing.heartbeatMs,
  });
  const worker = new DurableRunWorker({
    controller,
    workerId: `nightshift-${runId}`,
    pollIntervalMs: timing.pollIntervalMs,
    // The worker must outlive the whole night window, so idle handling never ends the night early.
    idleTimeoutMs: Math.max(config.WORKER_IDLE_TIMEOUT_SEC * 1000, config.NIGHT_WINDOW_HOURS * 3_600_000),
    recoverStaleAfterMs: timing.staleRunMs,
  });
  return { ...parts, runId, ctx, store, controller, worker };
}

/**
 * Resets crash victims and, if any were found, logs where the run resumes. Steps the crash
 * left in doubt in Omega's journal are released so they run again; completed ones replay.
 */
export async function recoverOnStartup(night: NightProcess, crashed = false): Promise<boolean> {
  const { ctx } = night;
  await reapOrphans(ctx);
  await releaseInDoubtSteps(ctx.dataDir);
  const { state, summary } = recover(ctx.holder.state, ctx.now());
  ctx.holder.state = state;
  await saveState(state, ctx.dataDir);
  if (summary.reset.length === 0 && summary.failed.length === 0) {
    if (crashed) {
      await report(ctx, "system", "resumed", { message: resumeMessage(ctx) });
    }
    return crashed;
  }
  await report(ctx, "system", "resumed", {
    message: summary.message,
    ...(summary.position ?? {}),
  });
  return true;
}

/** Submits the night's durable run once; a restart finds the existing record instead. */
export async function submitOnce(night: NightProcess): Promise<boolean> {
  const runs = await night.store.list();
  const live = ["queued", "running", "paused", "waiting_for_input", "succeeded"];
  if (runs.some((run) => run.metadata?.["runId"] === night.runId && live.includes(run.status))) {
    return false;
  }
  await night.controller.submit(
    night.orchestrator,
    { input: `Run night ${night.runId}` },
    { metadata: { runId: night.runId } },
  );
  await report(night.ctx, "system", "job_started", { message: `Night ${night.runId} started` });
  return true;
}

export function startHeartbeat(night: NightProcess): () => void {
  const beat = (): void => {
    if (night.ctx.holder.state.status === "finished" || night.ctx.flags.finishing === true) {
      return; // nothing may follow job_finished
    }
    void report(night.ctx, "system", "heartbeat").catch((error: unknown) => {
      console.error("heartbeat failed", error instanceof Error ? error.message : error);
    });
  };
  const timer = setInterval(beat, night.ctx.config.HEARTBEAT_INTERVAL_SEC * 1000);
  return () => clearInterval(timer);
}

/**
 * Resolves once the night wrote job_finished, so the process can stop its worker and exit; also
 * resolves, without leaving its timer behind, when `signal` aborts (the worker ended first).
 */
export function untilFinished(night: NightProcess, pollMs = 250, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      clearInterval(timer);
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setInterval(() => {
      if (night.ctx.holder.state.status === "finished") {
        stop();
      }
    }, pollMs);
    if (signal?.aborted) {
      stop();
    } else {
      signal?.addEventListener("abort", stop);
    }
  });
}

export interface MainOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  now?: () => Date;
  tools?: Tools;
  log?: (message: string) => void;
  exit?: (code: number) => void;
  runPrefix?: string;
  timing?: NightTiming;
}

export async function main(options: MainOptions = {}): Promise<number> {
  const { dataDir = DATA_DIR, log = (message: string) => console.error(message) } = options;
  const config = loadConfig(options.env);
  const lock = acquireRunLock(dataDir, log);
  if (!lock.ok) {
    log(`another nightshift run is active (pid ${lock.pid})`);
    return 1;
  }
  const uninstall = installSignalHandlers({
    beforeExit: lock.release,
    ...(options.exit ? { exit: options.exit } : {}),
  });
  let stopHeartbeat = (): void => {};
  const waiting = new AbortController();
  try {
    // Owner-only data/: tightens what an older version or a `> data/run.log` redirect created, and
    // pre-creates Omega's journal so its appends keep the 0600 mode.
    await secureDataDir(dataDir, [JOURNAL_FILE]);
    const night = await buildNight({
      config,
      dataDir,
      ...(options.now ? { now: options.now } : {}),
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.runPrefix ? { runPrefix: options.runPrefix } : {}),
      ...(options.timing ? { timing: options.timing } : {}),
    });
    for (const pid of lock.reaped) {
      await report(night.ctx, "system", "orphan_killed", { pid, message: `killed orphaned child process group ${pid} left by the crashed run` });
    }
    if (await recoverOnStartup(night, lock.recovered)) {
      log(`resumed run ${night.runId}`);
    }
    // Releasing in-doubt steps rewrites the journal with the default mode.
    await secureDataDir(dataDir);
    stopHeartbeat = startHeartbeat(night);
    await submitOnce(night);
    await Promise.race([night.worker.run(), untilFinished(night, undefined, waiting.signal)]);
    return 0;
  } finally {
    waiting.abort();
    stopHeartbeat();
    uninstall();
    lock.release();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
