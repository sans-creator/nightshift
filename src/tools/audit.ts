import semver from "semver";
import { z } from "zod";
import { runCommand, type Limits } from "./exec.js";
import { detectPackageManager, type PackageManager } from "./npm.js";
import { highestSeverity, severitySchema, type Advisory, type Security, type Severity } from "../state/security.js";
import { parseJsonOrUndefined } from "./util.js";

/** One advisory against one package, as the manager's audit reports it. */
export interface AuditAdvisory {
  id: string;
  pkg: string;
  severity: Severity;
  title: string;
  url: string;
  /** The vulnerable version range; undefined when the audit did not give one. */
  range?: string;
}

export type AuditResult =
  | { ok: true; advisories: AuditAdvisory[]; durationMs: number }
  | { ok: false; reason: string; message: string };

const id = z.union([z.string(), z.number()]).transform(String);
const text = z.string().optional();

const npmVia = z.union([
  z.string(),
  z.object({ source: id.optional(), name: z.string(), title: text, url: text, severity: text, range: text }),
]);
const npmSchema = z.object({ vulnerabilities: z.record(z.string(), z.object({ via: z.array(npmVia).default([]) })) });

const flatAdvisory = z.object({
  id: id.optional(),
  github_advisory_id: text,
  module_name: z.string(),
  severity: text,
  title: text,
  url: text,
  vulnerable_versions: text,
});
const pnpmSchema = z.object({ advisories: z.record(z.string(), flatAdvisory) });
const yarnLine = z.object({ type: z.string(), data: z.object({ advisory: flatAdvisory }).optional() });

function severityOf(raw: string | undefined): Severity {
  const parsed = severitySchema.safeParse(raw);
  return parsed.success ? parsed.data : "low";
}

/** The GHSA id from an advisory URL when there is one, else the manager's own id. */
function idOf(url: string | undefined, fallback: string | undefined): string | undefined {
  const last = url?.split("/").at(-1);
  return last?.startsWith("GHSA-") ? last : fallback;
}

function fromNpm(parsed: z.infer<typeof npmSchema>): AuditAdvisory[] {
  const out: AuditAdvisory[] = [];
  for (const entry of Object.values(parsed.vulnerabilities)) {
    for (const via of entry.via) {
      const advisoryId = typeof via === "string" ? undefined : idOf(via.url, via.source);
      if (typeof via !== "string" && advisoryId !== undefined) {
        out.push({ id: advisoryId, pkg: via.name, severity: severityOf(via.severity), title: via.title ?? "", url: via.url ?? "", ...(via.range === undefined ? {} : { range: via.range }) });
      }
    }
  }
  return out;
}

function fromFlat(entries: readonly z.infer<typeof flatAdvisory>[]): AuditAdvisory[] {
  const out: AuditAdvisory[] = [];
  for (const entry of entries) {
    const advisoryId = entry.github_advisory_id ?? idOf(entry.url, entry.id);
    if (advisoryId !== undefined) {
      out.push({ id: advisoryId, pkg: entry.module_name, severity: severityOf(entry.severity), title: entry.title ?? "", url: entry.url ?? "", ...(entry.vulnerable_versions === undefined ? {} : { range: entry.vulnerable_versions }) });
    }
  }
  return out;
}

function dedupe(advisories: readonly AuditAdvisory[]): AuditAdvisory[] {
  return [...new Map(advisories.map((a) => [`${a.pkg}\0${a.id}`, a])).values()];
}

/** Parses `<manager> audit --json` output; undefined when it is not an audit report. */
export function parseAudit(manager: PackageManager, stdout: string): AuditAdvisory[] | undefined {
  if (manager === "yarn") {
    const lines = stdout.split("\n").map((line) => yarnLine.safeParse(parseJsonOrUndefined(line)));
    const parsed = lines.flatMap((line) => (line.success ? [line.data] : []));
    if (parsed.length === 0) {
      return undefined;
    }
    return dedupe(fromFlat(parsed.flatMap((line) => (line.type === "auditAdvisory" && line.data ? [line.data.advisory] : []))));
  }
  const json = parseJsonOrUndefined(stdout);
  if (manager === "pnpm") {
    const parsed = pnpmSchema.safeParse(json);
    return parsed.success ? dedupe(fromFlat(Object.values(parsed.data.advisories))) : undefined;
  }
  const parsed = npmSchema.safeParse(json);
  return parsed.success ? dedupe(fromNpm(parsed.data)) : undefined;
}

/** `audit` exits non-zero when it finds vulnerabilities; that is success when a report was printed. */
export async function audit(cwd: string, limits: Limits, manager?: PackageManager): Promise<AuditResult> {
  const detected = manager === undefined ? await detectPackageManager(cwd) : { ok: true as const, manager };
  if (!detected.ok) {
    return { ok: false, reason: detected.reason, message: detected.message };
  }
  const result = await runCommand(detected.manager, ["audit", "--json"], { cwd, ...limits });
  const advisories = result.stdout.trim() === "" ? undefined : parseAudit(detected.manager, result.stdout);
  if (advisories === undefined) {
    const why = result.ok ? "parse-failed" : result.reason;
    return { ok: false, reason: why, message: `${detected.manager} audit produced no usable report (${why})` };
  }
  return { ok: true, advisories, durationMs: result.durationMs };
}

/** Does `target` fall outside the vulnerable range? undefined when the range cannot tell. */
function outsideRange(range: string | undefined, target: string): boolean | undefined {
  if (range === undefined || range.trim() === "" || semver.validRange(range) === null) {
    return undefined;
  }
  return !semver.satisfies(target, range, { includePrerelease: true });
}

/** The advisories of `pkg` that moving to `target` resolves (or may resolve); undefined for none. */
export function securityFor(advisories: readonly AuditAdvisory[], pkg: string, target: string): Security | undefined {
  const found: Advisory[] = [];
  for (const entry of advisories.filter((a) => a.pkg === pkg)) {
    const outside = outsideRange(entry.range, target);
    if (outside !== false) {
      found.push({ id: entry.id, severity: entry.severity, title: entry.title, url: entry.url, certainty: outside === true ? "resolved" : "may" });
    }
  }
  const severity = highestSeverity(found.map((a) => a.severity));
  return severity === undefined ? undefined : { severity, advisories: found };
}
