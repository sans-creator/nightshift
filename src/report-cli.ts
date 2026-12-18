import { pathToFileURL } from "node:url";
import { generateSummary } from "./agents/summary-file.js";

/** `pnpm report -- --data <dir> [--heartbeat <sec>]`: rebuilds summary.json from a data dir. */
export function parseArgs(argv: readonly string[]): { data: string; heartbeat?: number } {
  const args = argv.filter((arg) => arg !== "--");
  const value = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };
  const heartbeat = value("--heartbeat");
  return { data: value("--data") ?? "data", ...(heartbeat === undefined ? {} : { heartbeat: Number(heartbeat) }) };
}

export async function run(argv: readonly string[], log: (message: string) => void = console.log): Promise<number> {
  const { data, heartbeat } = parseArgs(argv);
  try {
    log(`wrote ${await generateSummary(data, heartbeat)}`);
    return 0;
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
