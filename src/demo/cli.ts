import { pathToFileURL } from "node:url";
import { parseDemoArgs, runDemo } from "./demo.js";
import { wantsColor } from "./printer.js";

export interface CliIo {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
  isTty: boolean;
  idleSec?: number;
}

/** `pnpm demo [-- --fresh]`: the exit code of the fake night (2 for a usage error). */
export async function runCli(io: CliIo): Promise<number> {
  const args = parseDemoArgs(io.argv, io.env);
  if ("error" in args) {
    io.write(`${args.error}\n`);
    return 2;
  }
  return runDemo({
    ...args,
    write: io.write,
    color: wantsColor(io.env, io.isTty),
    ...(io.idleSec === undefined ? {} : { idleSec: io.idleSec }),
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli({
    argv: process.argv.slice(2),
    env: process.env,
    write: (text) => process.stdout.write(text),
    isTty: process.stdout.isTTY,
  }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
