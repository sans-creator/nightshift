import { realProbe, reapOrphan, type ProcessProbe } from "../tools/orphan.js";
import { clearTirionChild } from "../state/state.js";
import { transition, type RunContext } from "./context.js";
import { report } from "./reporter.js";

/** Before resuming: end any Tirion process the crashed run left editing the target. */
export async function reapOrphans(ctx: RunContext, probe: ProcessProbe = realProbe, waitMs?: number): Promise<void> {
  for (const item of ctx.holder.state.items) {
    const child = item.tirionChild;
    if (item.status !== "in_progress" || child === undefined) {
      continue;
    }
    const outcome = item.tirionSessionId === undefined
      ? ({ action: "skipped", reason: "no Tirion session id recorded" } as const)
      : await reapOrphan(child, item.tirionSessionId, probe, waitMs);
    if (outcome.action === "killed") {
      await report(ctx, "system", "orphan_killed", { pkg: item.pkg, pid: child.pid, message: `killed orphaned Tirion process ${child.pid}` });
    } else if (outcome.action === "skipped") {
      await report(ctx, "system", "orphan_check_skipped", { pkg: item.pkg, message: outcome.reason });
    }
    await transition(ctx, (state) => clearTirionChild(state, item.pkg));
  }
}
