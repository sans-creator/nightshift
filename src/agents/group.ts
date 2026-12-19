import { skipItem, type Item } from "../state/state.js";
import { findItem, transition, type RunContext } from "./context.js";

/** Pending items for the other packages npm named in a conflict, minus any with their own open PR. */
export async function groupMembers(
  ctx: RunContext,
  leader: Item,
  names: readonly string[],
  blocked: (item: Item) => Promise<string | undefined>,
): Promise<Item[]> {
  const members: Item[] = [];
  for (const name of names) {
    const member = name === leader.pkg ? undefined : findItem(ctx, name);
    if (member?.status === "pending" && (await blocked(member)) === undefined) {
      members.push(member);
    }
  }
  return members;
}

async function closeMembers(ctx: RunContext, reasonOf: (pkg: string) => string): Promise<void> {
  for (const pkg of ctx.flags.group ?? []) {
    if (findItem(ctx, pkg)?.status === "pending") {
      await transition(ctx, (state) => skipItem(state, pkg, reasonOf(pkg), ctx.now()));
    }
  }
  ctx.flags.group = undefined;
}

/** The group's leader gave up: its members share the honest reason instead of being retried one by one. */
export function groupFailed(ctx: RunContext, leader: Item, reason: string): Promise<void> {
  return closeMembers(ctx, () => `Group upgrade with ${leader.pkg} did not go through: ${reason}`);
}

/** The leader's PR carries every member's upgrade. */
export function groupDone(ctx: RunContext, leader: Item, prUrl: string): Promise<void> {
  return closeMembers(ctx, () => `Upgraded together with ${leader.pkg} in ${prUrl}`);
}
