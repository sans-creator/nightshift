import { join } from "node:path";
import {
  agent,
  createOmega,
  defineCrew,
  FileOmegaDurableTaskJournalStore,
  tool,
  type AgentSpec,
  type Crew,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaApp,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { finishRun, saveState } from "../state/state.js";
import { activeItem, type RunContext } from "./context.js";
import { runGatekeeper } from "./gatekeeper.js";
import { report, runReporter } from "./reporter.js";
import { generateSummary } from "./summary-file.js";
import { returnToMain } from "./rollback.js";
import { runScout } from "./scout.js";
import { runUpgrader } from "./upgrader.js";

/** Omega finds a provider by id, and an agent's `model` must equal it. */
export const PROVIDER_ID = "nightshift-steps";
export const ORCHESTRATOR_ID = "nightshift";

export const JOURNAL_FILE = "journal.jsonl";

type Step = () => Promise<string>;

/** The tool that runs a crew task's step; Omega journals its result, so a resumed kickoff replays it. */
export function stepToolName(id: string): string {
  return `run_${id}`;
}

function stepTool(id: string, step: Step): ToolDefinition {
  return tool({
    name: stepToolName(id),
    description: `Runs the deterministic ${id} step.`,
    execute: async () => ({ status: await step() }),
  });
}

/** The status a step tool returned, or an error naming what the tool reported instead. */
function stepStatus(message: Message): string {
  const content = typeof message.content === "string" ? message.content : "";
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === "object" && parsed !== null && "status" in parsed && typeof parsed.status === "string") {
      return parsed.status;
    }
  } catch {
    // not JSON: fall through to the failure below
  }
  throw new Error(`step tool ${message.name ?? "?"} failed: ${content.slice(0, 500)}`);
}

/**
 * A model provider that makes no model call. A crew task's first turn asks for its step tool,
 * which Omega runs through its journal; the next turn answers with the tool's status. The
 * orchestrator, which only kicks the crew off, runs its step directly.
 */
export function createStepProvider(direct: Readonly<Record<string, Step>>): ModelProvider {
  return {
    id: PROVIDER_ID,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const id = request.agent.id;
      const last = request.messages.at(-1);
      if (last?.role === "tool") {
        return { content: stepStatus(last) };
      }
      const step = direct[id];
      if (step) {
        return { content: await step() };
      }
      return { content: "", toolCalls: [{ id: `call-${id}`, name: stepToolName(id), arguments: {} }] };
    },
  };
}

function stepAgent(id: string, instructions: string, tools: readonly ToolDefinition[] = []) {
  return agent({ id, name: id, instructions, model: PROVIDER_ID, tools });
}

/** Omega's file-backed tool journal for the night: completed crew steps are recorded here. */
export function journalPath(dataDir: string): string {
  return join(dataDir, JOURNAL_FILE);
}

/**
 * Omega refuses to re-run a step journaled as started or failed, since it cannot know the
 * effect is safe to repeat. Ours are idempotent by design (state.ts), so after a crash we clear
 * such epochs and let the step run again; succeeded steps stay and are replayed.
 */
export async function releaseInDoubtSteps(dataDir: string): Promise<number> {
  const store = new FileOmegaDurableTaskJournalStore(journalPath(dataDir));
  const records = await store.list();
  const epochs = new Map<string, { taskId: string; epochId: string }>();
  for (const record of records) {
    if (record.status === "started" || record.status === "failed") {
      epochs.set(`${record.taskId}\u0000${record.epochId}`, { taskId: record.taskId, epochId: record.epochId });
    }
  }
  for (const epoch of epochs.values()) {
    await store.prune({ ...epoch, terminalOnly: false });
  }
  return epochs.size;
}

const TASKS = [
  ["scout", "Find outdated dependencies in the target repository and queue them, patch first."],
  ["upgrader", "Upgrade the queued package on its own branch and get the build and tests green."],
  ["gatekeeper", "Scan the candidate into the staging Sonar project, compare with the baseline, then push and open a PR or roll back."],
  ["reporter", "Record the final outcome of the package in the event log."],
] as const;

export interface Night {
  app: OmegaApp;
  crew: Crew;
  orchestrator: AgentSpec;
}

async function finishJob(ctx: RunContext): Promise<string> {
  ctx.holder.state = finishRun(ctx.holder.state);
  await saveState(ctx.holder.state, ctx.dataDir);
  await report(ctx, "system", "job_finished", {
    message: `${ctx.holder.state.items.length} package(s) processed`,
  });
  await generateSummary(ctx.dataDir, ctx.config.HEARTBEAT_INTERVAL_SEC, ctx.config.TARGET_REPO_SLUG);
  return "finished";
}

/**
 * One kickoff handles one package. Kick off again, under a stable per-round execution id, until
 * nothing is left to do; the round count is bounded so a stuck item cannot loop forever.
 */
async function drainQueue(ctx: RunContext, crew: Crew): Promise<void> {
  for (let round = 0; ; round++) {
    await crew.kickoff({}, { executionId: round === 0 ? ctx.runId : `${ctx.runId}-${round}` });
    if (!activeItem(ctx)) {
      return;
    }
    if (round >= ctx.holder.state.items.length) {
      throw new Error("the queue did not drain: an item is still unfinished after every round");
    }
  }
}

/** Builds the Omega app and the four-task crew; the orchestrator agent kicks the crew off. */
export function buildCrew(ctx: RunContext): Night {
  const built: { crew?: Crew } = {};
  const steps: Record<(typeof TASKS)[number][0], Step> = {
    scout: async () => (await runScout(ctx), "scouted"),
    upgrader: async () => (await runUpgrader(ctx), "upgraded"),
    gatekeeper: async () => (await runGatekeeper(ctx), "gated"),
    reporter: async () => {
      for (const item of ctx.holder.state.items) {
        await runReporter(ctx, item.pkg);
      }
      return "reported";
    },
  };
  const kickoff: Step = async () => {
    if (!built.crew) {
      throw new Error("crew is not built");
    }
    await drainQueue(ctx, built.crew);
    await returnToMain(ctx);
    return finishJob(ctx);
  };
  const orchestrator = stepAgent(ORCHESTRATOR_ID, "Run the night's crew.");
  const app = createOmega({
    providers: [createStepProvider({ [ORCHESTRATOR_ID]: kickoff })],
    agents: [
      orchestrator,
      ...TASKS.map(([id, text]) => stepAgent(id, text, [stepTool(id, steps[id])])),
    ],
    journal: { store: new FileOmegaDurableTaskJournalStore(journalPath(ctx.dataDir)), runId: ctx.runId },
  });
  const crew = defineCrew({
    app,
    tasks: TASKS.map(([id, description]) => ({
      id,
      agent: id,
      description,
      expectedOutput: "A short status word.",
    })),
  });
  built.crew = crew;
  return { app, crew, orchestrator: orchestrator.spec };
}
