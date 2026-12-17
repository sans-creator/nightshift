import {
  agent,
  createOmega,
  defineCrew,
  type AgentSpec,
  type Crew,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaApp,
} from "@future-agi/omega-core";
import { finishRun, saveState } from "../state/state.js";
import type { RunContext } from "./context.js";
import { runGatekeeper } from "./gatekeeper.js";
import { report, runReporter } from "./reporter.js";
import { runScout } from "./scout.js";
import { runUpgrader } from "./upgrader.js";

/** Omega finds a provider by id, and an agent's `model` must equal it. */
export const PROVIDER_ID = "nightshift-steps";
export const ORCHESTRATOR_ID = "nightshift";

type Step = () => Promise<string>;

/**
 * A model provider that makes no model call: it runs the deterministic TypeScript step named
 * by the agent id. Omega contributes durable runs, checkpoints and recovery, not tokens.
 */
export function createStepProvider(steps: Readonly<Record<string, Step>>): ModelProvider {
  return {
    id: PROVIDER_ID,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const step = steps[request.agent.id];
      if (!step) {
        throw new Error(`no deterministic step registered for agent "${request.agent.id}"`);
      }
      return { content: await step() };
    },
  };
}

function stepAgent(id: string, instructions: string) {
  return agent({ id, name: id, instructions, model: PROVIDER_ID });
}

const TASKS = [
  ["scout", "Find outdated dependencies in the target repository and queue them, patch first."],
  ["upgrader", "Upgrade the queued package on its own branch and get the build and tests green."],
  ["gatekeeper", "Push the branch, wait for a fresh SonarQube analysis and open a PR or roll back."],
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
  return "finished";
}

/** Builds the Omega app and the four-task crew; the orchestrator agent kicks the crew off. */
export function buildCrew(ctx: RunContext): Night {
  const built: { crew?: Crew } = {};
  const steps: Record<string, Step> = {
    scout: async () => (await runScout(ctx), "scouted"),
    upgrader: async () => (await runUpgrader(ctx), "upgraded"),
    gatekeeper: async () => (await runGatekeeper(ctx), "gated"),
    reporter: async () => (await runReporter(ctx, ctx.holder.state.items[0]?.pkg), "reported"),
    [ORCHESTRATOR_ID]: async () => {
      if (!built.crew) {
        throw new Error("crew is not built");
      }
      await built.crew.kickoff({}, { executionId: ctx.runId });
      return finishJob(ctx);
    },
  };
  const orchestrator = stepAgent(ORCHESTRATOR_ID, "Run the night's crew.");
  const app = createOmega({
    providers: [createStepProvider(steps)],
    agents: [orchestrator, ...TASKS.map(([id, text]) => stepAgent(id, text))],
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
