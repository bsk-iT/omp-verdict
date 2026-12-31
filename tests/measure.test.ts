import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDelegationSummary, scanSession, type SessionScan } from "../scripts/measure";

/**
 * Synthetic transcripts only: deterministic timestamps, models, usage and prompt text.
 * The scanner under test reads these fixtures, never the real session history.
 * Route contract (positional): line 1 `Project root: <abs>`, line 2 exact marker,
 * line 3 exact `Reference: <concrete>` for code-write; `task` or first step only.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-measure-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const writeJsonl = (rel: string, entries: unknown[]): string => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  return file;
};
const T = (hour: number, minute: number, second = 0): string =>
  `2026-01-01T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
const canon = (rootLine: string, marker: string, rest: string[] = []): string =>
  [`Project root: ${rootLine}`, marker, ...rest].join("\n");

type UsageSpec = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: number };
const msg = (at: string, provider: string, model: string, usage?: UsageSpec, content: unknown[] = []) => ({
  type: "message",
  timestamp: at,
  message: {
    role: "assistant",
    provider,
    model,
    content,
    ...(usage
      ? {
          usage: {
            ...(usage.input !== undefined ? { input: usage.input } : {}),
            ...(usage.output !== undefined ? { output: usage.output } : {}),
            ...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
            ...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
            ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
            ...(usage.cost !== undefined ? { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost } } : {}),
          },
        }
      : {}),
  },
});
const taskCall = (id: string, args: unknown) => ({ type: "toolCall", id, name: "task", arguments: args });
const yieldEntry = (at: string) => ({ timestamp: at, message: { toolName: "yield" } });

const mainOne = writeJsonl("bucket/session-one.jsonl", [
  { type: "session", cwd: "C:\\fixture-one", timestamp: T(0, 0) },
  { type: "custom", customType: "bsk.verdict", data: { mode: "once" }, timestamp: T(0, 0) },
  msg(T(0, 0), "prov-main", "main-model", { input: 100, output: 20, cacheRead: 50, cacheWrite: 5, totalTokens: 175, cost: 0.01 }, [
    taskCall("c1", {
      agent: "scout",
      name: "run-scout-1",
      task: canon("E:\\fixture-one", "Maestro route: bulk-read", ["SECRET_PROMPT scout detail C:\\secret-path"]),
    }),
  ]),
  msg(T(0, 5), "prov-main", "main-model", undefined, [
    taskCall("c2", {
      agent: "sonic",
      name: "run-sonic-1",
      task: canon("E:\\fixture-one", "Maestro route: code-write", ["Reference: E:\\fixture-one\\ref-gen.txt", "SECRET_PROMPT sonic detail"]),
    }),
  ]),
  { type: "custom_message", customType: "session-stop-continuation", content: "verdict: blocked, spawn verifier", timestamp: T(0, 10) },
  { type: "custom", customType: "tool_execution_start", data: { toolName: "edit", toolCallId: "e1" }, timestamp: T(0, 11) },
  msg(T(0, 20), "prov-main", "main-model", undefined, [
    taskCall("c3", { agent: "verifier", name: "run-verifier-1", task: "review it" }),
  ]),
]);
writeJsonl("bucket/session-one/run-scout-1.jsonl", [
  msg(T(0, 0), "prov-scout", "scout-model", { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 0, totalTokens: 3100, cost: 0.002 }),
  msg(T(0, 0, 30), "prov-scout", "scout-model"),
  yieldEntry(T(0, 1)),
  { type: "custom", customType: "session_exit", timestamp: T(0, 8) },
]);
writeJsonl("bucket/session-one/run-sonic-1.jsonl", [
  msg(T(0, 11), "prov-sonic", "sonic-a", { input: 10, output: 1, cacheRead: 0, cacheWrite: 7, cost: 0.001 }),
  msg(T(0, 12), "prov-sonic", "sonic-b", { input: 20, output: 2, cacheRead: 0, cost: 0.002 }),
  yieldEntry(T(0, 13)),
]);
writeJsonl("bucket/session-one/run-verifier-1.jsonl", [
  msg(T(0, 20), "prov-verifier", "verifier-model", { input: 40, output: 8, cacheRead: 10, cacheWrite: 2, totalTokens: 60, cost: 0.004 }),
  yieldEntry(T(0, 21)),
]);

const mainTwo = writeJsonl("bucket/session-two.jsonl", [
  { type: "session", cwd: "C:\\fixture-two", timestamp: T(1, 0) },
  msg(T(1, 0), "prov-main2", "main-two", { input: 5, output: 1, cacheRead: 2, cacheWrite: 3 }, [
    taskCall("c1", {
      agent: "task",
      name: "run-gen-1",
      task: canon("E:\\fixture-two", "Maestro route: code-write", ["Reference: ref/gen.txt", "SECRET_PROMPT gen detail"]),
    }),
  ]),
  msg(T(1, 1), "prov-main2", "main-two", undefined, [
    taskCall("c2", { agent: "scout", name: "run-missing-1", task: canon("E:\\fixture-two", "Maestro route: bulk-read", ["look around"]) }),
  ]),
]);
writeJsonl("bucket/session-two/run-gen-1.jsonl", [
  msg(T(1, 2), "prov-gen", "gen-model", { input: 500, output: 50, cacheWrite: 60, totalTokens: 610, cost: 0.005 }),
  msg(T(1, 2, 30), "prov-gen", "gen-model"),
]);
writeJsonl("bucket/session-two/unmatched-1.jsonl", [
  msg(T(1, 3), "prov-x", "x-model", { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, cost: 0.001 }),
  msg(T(1, 3, 10), "prov-x", "x-model"),
]);

const mainThree = writeJsonl("bucket/session-three.jsonl", [
  { type: "session", cwd: "C:\\fixture-three", timestamp: T(2, 0) },
  msg(T(2, 0), "prov-main2", "main-two", undefined, [
    taskCall("c1", { name: "run-ghost-1", task: canon("E:\\fixture-three", "Maestro route: code-write", ["Reference: scripts/gen.txt"]) }),
  ]),
]);

const scans: SessionScan[] = [scanSession(mainOne), scanSession(mainTwo), scanSession(mainThree)];
const [scanOne, scanTwo, scanThree] = scans;
const summary = buildDelegationSummary(scans);
const requestedOf = (route: string) => summary.byRequested.find((row) => row.route === route)!;
const effectiveOf = (route: string) => summary.byEffective.find((row) => row.route === route)!;

describe("measure delegations", () => {
  test("splits main, executors and verifier with real tokens and no double counting", () => {
    const usage = scanOne.report.usage;
    expect(usage.main.costUsd).toBeCloseTo(0.01);
    expect(usage.main.tokens).toEqual({ input: 100, output: 20, cacheRead: 50, cacheWrite: 5, totalTokens: 175 });
    expect(usage.executors.costUsd).toBeCloseTo(0.005);
    expect(usage.executors.tokens).toEqual({ input: 1030, output: 103, cacheRead: 2000, cacheWrite: 7, totalTokens: 3100 });
    expect(usage.executors.coverage.totalTokens).toBe(1);
    expect(usage.executors.coverage.cacheWrite).toBe(2);
    expect(usage.verifier.costUsd).toBeCloseTo(0.004);
    expect(usage.ambiguous.costUsd).toBeNull();
    expect(usage.total.costUsd).toBeCloseTo(
      (usage.main.costUsd ?? 0) + (usage.executors.costUsd ?? 0) + (usage.verifier.costUsd ?? 0),
    );
    expect(scanOne.report.mainCost).toBeCloseTo(0.01);
    expect(scanOne.report.agentCost).toBeCloseTo(0.005);
    expect(scanOne.report.verifierCost).toBeCloseTo(0.004);
    expect(scanOne.report.cost).toBeCloseTo(0.019);
    expect(scanOne.report.blocks).toBe(1);
    expect(scanOne.report.reworkBlocks).toBe(1);
    expect(scanOne.report.verifierSpawns).toBe(1);
  });

  test("correlates each message with its effective model, including a mid-run switch", () => {
    const byModel = scanOne.report.usageByModel;
    expect(byModel).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: "prov-main/main-model", role: "main", route: null }),
        expect.objectContaining({ model: "prov-scout/scout-model", role: "executor", route: "bulk-read" }),
        expect.objectContaining({ model: "prov-verifier/verifier-model", role: "verifier", route: null }),
      ]),
    );
    const sonicA = byModel.find((row) => row.model === "prov-sonic/sonic-a")!;
    const sonicB = byModel.find((row) => row.model === "prov-sonic/sonic-b")!;
    expect(sonicB.usage.tokens.cacheWrite).toBeNull();

    const sonicRun = scanOne.report.delegations.find((run) => run.agent === "sonic")!;
    expect(sonicRun.requested).toBe("code-write");
    expect(sonicRun.effectiveAgent).toBe("sonic");
    expect(sonicRun.effectiveRoute).toBe("code-write");
    expect(sonicRun.matched).toBe(true);
    expect(sonicRun.ambiguous).toBe(false);
    expect(sonicRun.models).toEqual(["prov-sonic/sonic-a", "prov-sonic/sonic-b"]);
    expect(sonicRun.model).toBe("prov-sonic/sonic-b");
    expect(sonicRun.seconds).toBe(120);
    expect(sonicRun.endKind).toBe("yield");
    expect(sonicRun.postBlock).toBe(true);
    expect(sonicA.usage.costUsd).toBeCloseTo(0.001);
  });

  test("measures work to the yield, excluding the idle park tail", () => {
    const scout = scanOne.report.delegations.find((run) => run.agent === "scout")!;
    expect(scout).toMatchObject({ seconds: 60, endKind: "yield", parked: true, postBlock: false, requested: "bulk-read" });
    const gen = scanTwo.report.delegations.find((run) => run.agent === "task")!;
    expect(gen).toMatchObject({ seconds: 30, endKind: "last-entry", parked: false });
    expect(gen.requested).toBe("code-write");
    // Persisted final profile is `task`: observed, never declared routed by assumption.
    expect(gen.effectiveAgent).toBe("task");
    expect(gen.effectiveRoute).toBeNull();
  });

  test("keeps absent measurements null instead of a measured zero", () => {
    expect(scanTwo.report.usage.main.costUsd).toBeNull();
    expect(scanTwo.report.usage.main.tokens.input).toBe(5);
    expect(scanTwo.report.usage.verifier.costUsd).toBeNull();
    expect(scanTwo.report.usage.verifier.tokens.input).toBeNull();
    expect(scanThree.report.usage.executors.costUsd).toBeNull();
    expect(scanThree.report.delegations).toEqual([]);
    expect(effectiveOf("ambiguous").usage.costUsd).toBeNull();
    expect(effectiveOf("ambiguous").work.totalSeconds).toBeNull();
    expect(summary.usage.ambiguous.costUsd).toBeNull();
  });

  test("aggregates requested vs effective without masking cost", () => {
    const bulk = requestedOf("bulk-read");
    expect(bulk).toMatchObject({
      validSpawns: 2,
      executedRuns: 1,
      unmatchedSpawns: 1,
      ambiguousSpawns: 0,
      unnamedSpawns: 0,
    });
    expect(bulk.usage.costUsd).toBeCloseTo(0.002);
    expect(bulk.work).toEqual({ runsWithDuration: 1, totalSeconds: 60, p50Seconds: 60, p90Seconds: 60 });

    const code = requestedOf("code-write");
    // Only the sonic-persisted spawn executes as code-write; the `task` one does not become routed.
    expect(code).toMatchObject({
      validSpawns: 3,
      executedRuns: 1,
      unmatchedSpawns: 1,
      ambiguousSpawns: 0,
      unnamedSpawns: 0,
    });
    expect(code.usage.costUsd).toBeCloseTo(0.003);
    expect(code.usage.tokens).toEqual({ input: 30, output: 3, cacheRead: 0, cacheWrite: 7, totalTokens: null });
    expect(code.work.totalSeconds).toBe(120);
    expect(code.postBlockRuns).toBe(1);
    expect(code.reworkEvaluatedRuns).toBe(1);
    expect(summary.invalidMarkerSpawns).toBe(0);

    expect(effectiveOf("bulk-read")).toMatchObject({ runs: 1 });
    expect(effectiveOf("bulk-read").usage.costUsd).toBeCloseTo(0.002);
    expect(effectiveOf("code-write")).toMatchObject({ runs: 1 });
    expect(effectiveOf("code-write").usage.costUsd).toBeCloseTo(0.003);
    expect(effectiveOf("none")).toMatchObject({ runs: 1 });
    expect(effectiveOf("none").usage.costUsd).toBeCloseTo(0.005);
    expect(effectiveOf("unmatched")).toMatchObject({ runs: 1 });
    expect(effectiveOf("unmatched").usage.costUsd).toBeCloseTo(0.001);
    expect(effectiveOf("ambiguous")).toMatchObject({ runs: 0 });

    expect(summary.usage.main.costUsd).toBeCloseTo(0.01);
    expect(summary.usage.executors.costUsd).toBeCloseTo(0.011);
    expect(summary.usage.verifier.costUsd).toBeCloseTo(0.004);
    expect(summary.usage.total.costUsd).toBeCloseTo(0.025);
    const effectiveCost = summary.byEffective.reduce((sum, row) => sum + (row.usage.costUsd ?? 0), 0);
    expect(summary.usage.executors.costUsd).toBeCloseTo(effectiveCost);
    expect(summary.byAgentRequested).toEqual(
      expect.arrayContaining([
        { agent: "scout", requested: "bulk-read", spawns: 2 },
        { agent: "sonic", requested: "code-write", spawns: 1 },
        { agent: "task", requested: "code-write", spawns: 1 },
        { agent: "(none)", requested: "code-write", spawns: 1 },
        { agent: "verifier", requested: "none", spawns: 1 },
      ]),
    );
  });

  test("never leaks prompt text, paths, references or spawn names into the new output", () => {
    const text = JSON.stringify(summary);
    expect(text).not.toContain("SECRET_PROMPT");
    expect(text).not.toContain("fixture-one");
    expect(text).not.toContain("ref-gen.txt");
    expect(text).not.toContain("secret-path");
    expect(text).not.toContain("run-scout-1");
    expect(JSON.stringify(scanOne.report.delegations)).not.toContain("SECRET_PROMPT");
    expect(JSON.stringify(scanOne.report.usageByModel)).not.toContain("ref-gen");
  });

  test("reads batched and stepped spawns (first step only) without a phantom container spawn", () => {
    const main = writeJsonl("bucket/session-batch.jsonl", [
      { type: "session", cwd: "C:\\fixture-batch", timestamp: T(3, 0) },
      msg(T(3, 0), "prov-main", "main-model", undefined, [
        taskCall("b1", {
          context: "batch",
          tasks: [
            { agent: "scout", name: "run-batch-1", task: canon("E:\\fixture-batch", "Maestro route: bulk-read", ["read it"]) },
            {
              agent: "sonic",
              name: "run-batch-2",
              steps: [canon("E:\\fixture-batch", "Maestro route: code-write", ["Reference: scripts/gen.txt"]), "more detail"],
            },
          ],
        }),
      ]),
    ]);
    writeJsonl("bucket/session-batch/run-batch-1.jsonl", [
      msg(T(3, 0), "prov-scout", "scout-model", { input: 10, cost: 0.001 }),
      msg(T(3, 1), "prov-scout", "scout-model"),
    ]);
    writeJsonl("bucket/session-batch/run-batch-2.jsonl", [
      msg(T(3, 0), "prov-sonic", "sonic-a", { input: 20, cost: 0.002 }),
      msg(T(3, 1), "prov-sonic", "sonic-a"),
    ]);
    const scan = scanSession(main);
    expect(scan.spawns).toHaveLength(2);
    expect(scan.report.delegations.map((run) => `${run.agent}/${run.requested}/${run.effectiveRoute}`)).toEqual(
      expect.arrayContaining(["scout/bulk-read/bulk-read", "sonic/code-write/code-write"]),
    );
    expect(scan.report.usage.executors.costUsd).toBeCloseTo(0.003);
  });
});

describe("measure route parser contract", () => {
  const parseSession = (rel: string, items: unknown[]): SessionScan => {
    const main = writeJsonl(rel, [
      { type: "session", cwd: "C:\\fixture-parse", timestamp: T(4, 0) },
      msg(T(4, 0), "prov-main", "main-model", undefined, items.map((args, i) => taskCall(`p${i}`, args))),
    ]);
    return scanSession(main);
  };
  const byName = (scan: SessionScan, name: string) => scan.spawns.find((spawn) => spawn.name === name)!;

  test("only the positional form counts; duplicates, conflicts and examples never route", () => {
    const scan = parseSession("bucket/session-parse.jsonl", [
      { agent: "task", name: "dup", task: canon("E:\\fx", "Maestro route: bulk-read", ["Maestro route: bulk-read"]) },
      { agent: "task", name: "conflict", task: canon("E:\\fx", "Maestro route: bulk-read", ["notes", "Maestro route: code-write"]) },
      { agent: "task", name: "firstline", task: "Maestro route: bulk-read\nProject root: E:\\fx" },
      { agent: "task", name: "inline", task: "Project root: E:\\fx\nplease use Maestro route: bulk-read for this" },
      {
        agent: "task",
        name: "example",
        task: ["Project root: E:\\fx", "Example of the syntax:", "```text", "Maestro route: bulk-read", "```"].join("\n"),
      },
      { agent: "task", name: "noroot", task: "read everything\nMaestro route: bulk-read" },
      { agent: "task", name: "coderef-late", task: canon("E:\\fx", "Maestro route: code-write", ["notes", "Reference: scripts/gen.txt"]) },
      { agent: "task", name: "coderef-interp", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: ${HOME}/gen.txt"]) },
      { agent: "task", name: "coderef-placeholder", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: <path>"]) },
      { agent: "task", name: "bulk-ref", task: canon("E:\\fx", "Maestro route: bulk-read", ["Reference: scripts/gen.txt"]) },
      { agent: "task", name: "code-outside", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: E:\\other\\gen.txt"]) },
      { agent: "task", name: "code-dotdot", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: ..\\gen.txt"]) },
      { agent: "task", name: "code-unc", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: \\\\server\\share\\gen.txt"]) },
      { agent: "task", name: "code-driverel", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: C:gen.txt"]) },
      { agent: "task", name: "code-ok", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: scripts/gen.txt"]) },
      { agent: "task", name: "code-abs-ok", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: E:\\fx\\scripts\\gen.txt"]) },
      { agent: "task", name: "code-rootrel-outside", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: \\outside\\gen.txt"]) },
      { agent: "task", name: "code-rootrel-inside", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: \\fx\\gen.txt"]) },
      { agent: "task", name: "interp-root", task: canon("E:\\${USER}\\fx", "Maestro route: bulk-read") },
      {
        agent: "task",
        name: "both",
        task: canon("E:\\fx", "Maestro route: bulk-read"),
        steps: [canon("E:\\fx", "Maestro route: bulk-read")],
      },
      { agent: "task", name: "step2", steps: ["Project root: E:\\fx\nprose first", "Maestro route: bulk-read"] },
      {
        agent: "task",
        name: "step-extra-marker",
        steps: [canon("E:\\fx", "Maestro route: bulk-read"), "Example:\nMaestro route: bulk-read"],
      },
      {
        agent: "task",
        name: "step-extra-ref",
        steps: [canon("E:\\fx", "Maestro route: code-write", ["Reference: scripts/gen.txt"]), "Reference: scripts/other.txt"],
      },
    ]);
    for (const name of ["dup", "conflict", "firstline", "inline", "example", "noroot", "coderef-late", "coderef-interp", "coderef-placeholder", "both", "step2", "bulk-ref", "code-outside", "code-dotdot", "code-unc", "code-driverel", "step-extra-marker", "step-extra-ref", "code-rootrel-outside", "interp-root"]) {
      expect(byName(scan, name).requested).toBeNull();
      expect(byName(scan, name).requestInvalid).toBe(true);
    }
    expect(byName(scan, "code-ok")).toMatchObject({ requested: "code-write", requestInvalid: false, effectiveAgent: "task" });
    expect(byName(scan, "code-abs-ok")).toMatchObject({ requested: "code-write", requestInvalid: false, effectiveAgent: "task" });
    expect(byName(scan, "code-rootrel-inside")).toMatchObject({ requested: "code-write", requestInvalid: false });
  });

  test("effective comes only from the persisted profile plus a unique child; no child means no correspondence", () => {
    const main = writeJsonl("bucket/session-obs.jsonl", [
      { type: "session", cwd: "C:\\fixture-obs", timestamp: T(9, 0) },
      msg(T(9, 0), "prov-main", "main-model", undefined, [
        taskCall("o1", { agent: "scout", name: "o-scout", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("o2", { agent: "task", name: "o-task", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("o3", { agent: "sonic", name: "o-mismatch", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("o4", { name: "o-omitted", task: canon("E:\\fx", "Maestro route: code-write", ["Reference: scripts/gen.txt"]) }),
        taskCall("o5", { agent: "reviewer", name: "o-special", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("o6", { agent: "scout", name: "o-missing", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("o7", {
          tasks: [
            { agent: "verifier", name: "run-v", task: "review it" },
            { agent: "task", name: "o-batch", task: canon("E:\\fx", "Maestro route: bulk-read") },
          ],
        }),
      ]),
    ]);
    const child = (name: string, cost: number) =>
      writeJsonl(`bucket/session-obs/${name}.jsonl`, [
        msg(T(9, 1), "prov-g", "g-model", { input: 10, cost }),
        msg(T(9, 2), "prov-g", "g-model"),
      ]);
    child("o-scout", 0.001);
    child("o-task", 0.002);
    child("o-mismatch", 0.003);
    child("o-omitted", 0.004);
    child("o-special", 0.005);
    const scan = scanSession(main);
    const spawn = (name: string) => scan.spawns.find((s) => s.name === name)!;
    expect(spawn("o-scout")).toMatchObject({ requested: "bulk-read", effectiveAgent: "scout", effectiveRoute: "bulk-read", status: "matched" });
    expect(spawn("o-task")).toMatchObject({ requested: "bulk-read", effectiveAgent: "task", effectiveRoute: null });
    expect(spawn("o-mismatch")).toMatchObject({ requested: "bulk-read", effectiveAgent: "sonic", effectiveRoute: "code-write" });
    expect(spawn("o-omitted")).toMatchObject({ requested: "code-write", effectiveAgent: null, effectiveRoute: null });
    expect(spawn("o-special")).toMatchObject({ effectiveAgent: "reviewer", effectiveRoute: null });
    expect(spawn("o-missing")).toMatchObject({ effectiveAgent: "scout", status: "unmatched" });
    expect(spawn("o-batch")).toMatchObject({ requested: "bulk-read", effectiveAgent: "task", status: "unmatched" });

    const observed = buildDelegationSummary([scan]);
    expect(observed.byRequested.find((row) => row.route === "bulk-read")).toMatchObject({
      validSpawns: 6,
      executedRuns: 1,
      unmatchedSpawns: 2,
    });
    expect(observed.byRequested.find((row) => row.route === "code-write")).toMatchObject({ validSpawns: 1, executedRuns: 0 });
    expect(observed.byEffective.find((row) => row.route === "bulk-read")).toMatchObject({ runs: 1 });
    expect(observed.byEffective.find((row) => row.route === "bulk-read")!.usage.costUsd).toBeCloseTo(0.001);
    expect(observed.byEffective.find((row) => row.route === "code-write")!.usage.costUsd).toBeCloseTo(0.003);
    expect(observed.byEffective.find((row) => row.route === "none")).toMatchObject({ runs: 3 });
    expect(observed.byEffective.find((row) => row.route === "none")!.usage.costUsd).toBeCloseTo(0.011);
  });


  test("homonym spawn names never match a transcript and stay ambiguous", () => {
    const main = writeJsonl("bucket/session-dup.jsonl", [
      { type: "session", cwd: "C:\\fixture-dup", timestamp: T(6, 0) },
      msg(T(6, 0), "prov-main", "main-model", { input: 1, cost: 0.01 }, [
        taskCall("d1", { agent: "scout", name: "run-dup", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("d2", {
          agent: "sonic",
          name: "run-dup",
          task: canon("E:\\fx", "Maestro route: code-write", ["Reference: scripts/gen.txt"]),
        }),
        taskCall("d3", { agent: "verifier", name: "run-dupv", task: "review" }),
        taskCall("d4", { agent: "scout", name: "run-dupv", task: canon("E:\\fx", "Maestro route: bulk-read") }),
      ]),
    ]);
    writeJsonl("bucket/session-dup/run-dup.jsonl", [
      msg(T(6, 1), "prov-dup", "dup-model", { input: 10, cost: 0.007 }),
      msg(T(6, 2), "prov-dup", "dup-model"),
    ]);
    writeJsonl("bucket/session-dup/run-dupv.jsonl", [
      msg(T(6, 1), "prov-dup", "dup-model", { input: 10, cost: 0.009 }),
      msg(T(6, 2), "prov-dup", "dup-model"),
    ]);
    const scan = scanSession(main);
    expect(scan.spawns.every((spawn) => spawn.status === "ambiguous")).toBe(true);
    for (const run of scan.report.delegations) {
      expect(run).toMatchObject({ ambiguous: true, matched: false, agent: null, requested: null, effectiveAgent: null });
    }
    expect(scan.report.usage.ambiguous.costUsd).toBeCloseTo(0.016);
    expect(scan.report.usage.executors.costUsd).toBeNull();
    expect(scan.report.usage.verifier.costUsd).toBeNull();
    expect(scan.report.usage.total.costUsd).toBeCloseTo(0.026);
    expect(scan.report.agentCost).toBeCloseTo(0);
    expect(scan.report.verifierCost).toBeCloseTo(0);
    expect(scan.report.cost).toBeCloseTo(0.01);

    const dup = buildDelegationSummary([scan]);
    expect(dup.byRequested.find((row) => row.route === "bulk-read")).toMatchObject({ validSpawns: 2, ambiguousSpawns: 2, executedRuns: 0 });
    expect(dup.byRequested.find((row) => row.route === "code-write")).toMatchObject({ validSpawns: 1, ambiguousSpawns: 1, executedRuns: 0 });
    expect(dup.byEffective.find((row) => row.route === "ambiguous")).toMatchObject({ runs: 2 });
    expect(dup.byEffective.find((row) => row.route === "ambiguous")!.usage.costUsd).toBeCloseTo(0.016);
    expect(dup.usage.total.costUsd).toBeCloseTo(0.026);
  });

  test("an untimed yield makes delivery time unknown, never last-entry", () => {
    const main = writeJsonl("bucket/session-yt.jsonl", [
      { type: "session", cwd: "C:\\fixture-yt", timestamp: T(7, 0) },
      msg(T(7, 0), "prov-main", "main-model", undefined, [
        taskCall("y1", { agent: "task", name: "run-yt", task: "do it" }),
      ]),
    ]);
    writeJsonl("bucket/session-yt/run-yt.jsonl", [
      msg(T(7, 0), "prov-g", "g-model", { input: 10, cost: 0.001 }),
      msg(T(7, 1), "prov-g", "g-model"),
      { message: { toolName: "yield" } },
    ]);
    const scan = scanSession(main);
    const run = scan.report.delegations[0];
    expect(run.seconds).toBeNull();
    expect(run.endKind).toBeNull();
  });

  test("unsafe agent and model strings from transcripts are never republished", () => {
    const main = writeJsonl("bucket/session-bad.jsonl", [
      { type: "session", cwd: "C:\\fixture-bad", timestamp: T(8, 0) },
      msg(T(8, 0), "prov-main", "main-model", undefined, [
        taskCall("b1", { agent: "C:\\private\\agent-x", name: "run-badagent", task: canon("E:\\fx", "Maestro route: bulk-read") }),
        taskCall("b2", { agent: "scout\nFAKE-LINE", name: "run-bad2", task: canon("E:\\fx", "Maestro route: bulk-read") }),
      ]),
    ]);
    writeJsonl("bucket/session-bad/run-badagent.jsonl", [
      msg(T(8, 0), "ollama", "llama3.1:8b", { input: 10, cost: 0.001 }),
      msg(T(8, 1), "prov", "C:\\private\\model-x", { input: 20, cost: 0.002 }),
      msg(T(8, 2), "prov\nFAKE", "some-model", { input: 30, cost: 0.003 }),
      msg(T(8, 3), "prov", "C:/private/model-x", { input: 40, cost: 0.004 }),
      msg(T(8, 4), "prov", "/abs/model-x", { input: 50, cost: 0.005 }),
    ]);
    const scan = scanSession(main);
    const bad = buildDelegationSummary([scan]);
    expect(scan.spawns.every((spawn) => spawn.agentInvalid && spawn.agent === null)).toBe(true);
    expect(bad.byAgentRequested).toEqual(expect.arrayContaining([{ agent: "(invalid)", requested: "bulk-read", spawns: 2 }]));
    const run = scan.report.delegations.find((r) => r.models.includes("ollama/llama3.1:8b"))!;
    expect(run.agent).toBeNull();
    expect(run.agentInvalid).toBe(true);
    expect(run.models).toEqual(["ollama/llama3.1:8b"]);
    expect(scan.report.usageByModel.map((row) => row.model)).toEqual(
      expect.arrayContaining(["ollama/llama3.1:8b", "(unknown)"]),
    );
    const text = JSON.stringify(bad);
    expect(text).not.toContain("private/model-x");
    expect(text).not.toContain("abs/model-x");
    expect(text).not.toContain("private");
    expect(text).not.toContain("FAKE-LINE");
    expect(text).not.toContain("FAKE");
  });
});
