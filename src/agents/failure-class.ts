import type { ManagedResult } from "../tools/npm.js";

export type FailureClass =
  | "install-failed"
  | "build-failed"
  | "lint-failed"
  | "tests-failed"
  | "script-missing"
  | "environment";

export type Phase = "install" | "build" | "lint" | "test";

export type FailedResult = Exclude<ManagedResult, { ok: true }>;

export const NO_TEST_SCRIPT_REASON = "no test script — cannot verify the upgrade";

const PHASE_CLASS: Record<Phase, FailureClass> = {
  install: "install-failed",
  build: "build-failed",
  lint: "lint-failed",
  test: "tests-failed",
};

/** npm, pnpm and yarn wordings for "the package.json has no such script". */
const MISSING_SCRIPT =
  /missing script|ERR_PNPM_NO_SCRIPT|command "[^"]+" not found|couldn't find a script named/i;
const NETWORK =
  /\b(ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH)\b|network (error|timeout)|socket hang up/i;

/** Only code problems are worth a Tirion call. */
export function isCodeFailure(failure: FailureClass): boolean {
  return failure === "build-failed" || failure === "lint-failed" || failure === "tests-failed";
}

function classifyOutput(phase: Phase, text: string): FailureClass {
  if (phase !== "install" && MISSING_SCRIPT.test(text)) {
    return "script-missing";
  }
  if (phase === "install" && NETWORK.test(text)) {
    return "environment";
  }
  return PHASE_CLASS[phase];
}

/** Classifies one failed install/build/test step. */
export function classifyFailure(phase: Phase, result: FailedResult): FailureClass {
  if (!("stdout" in result)) {
    const fixable = result.reason !== "no-lockfile" && phase === "install";
    return fixable ? "install-failed" : "environment";
  }
  if (result.reason !== "nonzero-exit") {
    return "environment";
  }
  return classifyOutput(phase, `${result.stdout}\n${result.stderr}`);
}

interface Subject {
  pkg: string;
  from: string;
  to: string;
}

/** The skip/fail reason for a failure class; it names only what actually happened. */
export function describeFailure(failure: FailureClass, item: Subject, detail: string): string {
  const change = `${item.pkg} ${item.from} -> ${item.to}`;
  switch (failure) {
    case "install-failed":
      return `Installing ${item.pkg}@${item.to} failed: ${detail}`;
    case "build-failed":
      return `${change} breaks the build. ${detail}`.trim();
    case "lint-failed":
      return `${change} breaks the lint. ${detail}`.trim();
    case "tests-failed":
      return `${change} breaks the tests. ${detail}`.trim();
    case "script-missing":
      return `A script needed to verify ${change} is missing in the target: ${detail}`;
    case "environment":
      return `Environment problem (timeout, spawn failure or network) while verifying ${change}: ${detail}`;
  }
}
