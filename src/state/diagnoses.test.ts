import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DIAGNOSES_FILE, diagnosisKey, findDiagnosis, loadDiagnoses, recordDiagnosis } from "./diagnoses.js";

const item = { pkg: "glob", from: "8.1.0", to: "15.0.8" };
let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});
const fresh = (): string => (dir = mkdtempSync(join(tmpdir(), "ns-diag-")));

describe("diagnosis memory", () => {
  it("keys by package and versions, and starts empty", async () => {
    expect(diagnosisKey(item)).toBe("glob@8.1.0->15.0.8");
    expect(await loadDiagnoses(fresh())).toEqual({});
  });

  it("is found only while the fingerprint matches", async () => {
    const d = fresh();
    await recordDiagnosis(d, item, { reason: "obsolete test", fingerprint: "f1", sessionId: "s1", now: new Date("2026-12-18T01:00:00Z") });
    expect(await findDiagnosis(d, item, "f1")).toMatchObject({ verdict: "no-change", reason: "obsolete test", sessionId: "s1", firstSeen: "2026-12-18T01:00:00.000Z" });
    expect(await findDiagnosis(d, item, "f2")).toBeUndefined();
    expect(await findDiagnosis(d, { ...item, to: "16.0.0" }, "f1")).toBeUndefined();
  });

  it("keeps firstSeen while the fingerprint holds and restarts it when it changed", async () => {
    const d = fresh();
    await recordDiagnosis(d, item, { reason: "r", fingerprint: "f1", now: new Date("2026-12-18T01:00:00Z") });
    await recordDiagnosis(d, item, { reason: "r2", fingerprint: "f1", now: new Date("2026-12-19T01:00:00Z") });
    expect((await findDiagnosis(d, item, "f1"))?.firstSeen).toBe("2026-12-18T01:00:00.000Z");
    await recordDiagnosis(d, item, { reason: "r3", fingerprint: "f2", now: new Date("2026-12-20T01:00:00Z") });
    expect(await findDiagnosis(d, item, "f2")).toMatchObject({ firstSeen: "2026-12-20T01:00:00.000Z", reason: "r3" });
    expect(readdirSync(d)).toEqual([DIAGNOSES_FILE]);
  });

  it("treats a corrupt or mis-shaped file as empty", async () => {
    const d = fresh();
    writeFileSync(join(d, DIAGNOSES_FILE), "{nope");
    expect(await loadDiagnoses(d)).toEqual({});
    writeFileSync(join(d, DIAGNOSES_FILE), '{"a":{"verdict":"x"}}');
    expect(await loadDiagnoses(d)).toEqual({});
  });
});
