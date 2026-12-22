// `node --import ./scripts/register-ts.mjs src/x.ts` runs a TypeScript entry point without a build.
import { register } from "node:module";

register("./ts-resolve.mjs", import.meta.url);
