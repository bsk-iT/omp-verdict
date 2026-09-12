/**
 * Measures what the gate actually did, from the session transcripts OMP already writes.
 *
 * `omp-verdict status` is a live diagnostic for one session; this scans history, so the
 * question "does the gate pay for itself" has a data source instead of an impression.
 *
 * Usage: bun scripts/measure.ts [--cwd <substring>] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSIONS = path.join(os.homedir(), ".omp", "agent", "sessions");
const ARMED_TYPES = new Set(["on", "once"]);
const STOP_CONTINUATION = "session-stop-continuation";
const MUTATION_TOOLS = new Set(["edit", "write", "apply_patch"]);

type SessionReport = {
  session: string;
  cwd: string;
  armed: string[];
  verifierSpawns: number;
  mutations: number;
  blocks: number;
  outcome: string;
  mainCost: number;
  agentCost: number;
  verifierCost: number;
  cost: number;
  firstMutationStep: number | null;
  failReceipts: number;
  reworkBlocks: number;
};

type RunDuration = { agent: string; seconds: number };

/** JSONL lands here as untrusted blobs, so every read goes through a narrowing accessor. */
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Every assistant message carries its own spend; `cost.total` is the USD figure the report adds up. */
const spentIn = (entry: unknown): number | undefined =>
  number(record(record(record(record(entry)?.message)?.usage)?.cost)?.total);

const sessionFolder = (file: string): string => file.replace(/\.jsonl$/, "");

/** Nearest-rank percentile over an ascending list; shared by durations and costs. */
const at = (sorted: number[], percent: number): number =>
  sorted[Math.min(Math.floor((percent / 100) * sorted.length), sorted.length - 1)];

function readEntries(file: string): unknown[] {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const out: unknown[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A partially written tail line is expected on a live session; skip it.
    }
  }
  return out;
}

/** Only assistant messages carry `cost`; skipping every other line before `JSON.parse` keeps this cheap. */
function sumCost(file: string): number {
  let total = 0;
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('"cost"')) continue;
    try {
      const spent = spentIn(JSON.parse(line));
      if (spent !== undefined) total += spent;
    } catch {
      // A partially written tail line is expected on a live session; skip it.
    }
  }
  return total;
}

/**
 * Subagent spend lives in the session folder, one transcript per spawn. The names come from the
 * `task` calls, so the verifier's children can be told apart from every other subagent (advisor included).
 */
function scanChildCosts(folder: string, verifierNames: Set<string>): { agents: number; verifier: number } {
  let agents = 0;
  let verifier = 0;
  if (!fs.existsSync(folder)) return { agents, verifier };
  for (const child of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
    const spent = sumCost(path.join(folder, child.name));
    if (verifierNames.has(child.name.replace(/\.jsonl$/, ""))) verifier += spent;
    else agents += spent;
  }
  return { agents, verifier };
}

/** Task tool calls whose arguments name the verifier agent, flat or batched. */
function verifierTaskSpawns(entry: unknown): { spawns: number; names: string[] } {
  const names: string[] = [];
  let spawns = 0;
  const content = list(record(record(entry)?.message)?.content);

  for (const block of content) {
    const call = record(block);
    if (!call) continue;
    const kind = text(call.type);
    if (kind !== "toolCall" && kind !== "tool_use") continue;
    if (text(call.name) !== "task") continue;
    const args = record(call.arguments);
    if (!args) continue;

    const count = (agent: unknown, name: unknown): void => {
      if (text(agent) !== "verifier") return;
      spawns += 1;
      const spawnName = text(name);
      if (spawnName) names.push(spawnName);
    };

    count(args.agent, args.name);
    for (const item of list(args.tasks)) {
      const task = record(item);
      count(task?.agent, task?.name);
    }
  }

  return { spawns, names };
}

function scanSession(file: string): SessionReport {
  const armed: string[] = [];
  const verifierNames = new Set<string>();
  const blockPositions: number[] = [];
  const mutationPositions: number[] = [];
  const verifierSpawnPositions: number[] = [];
  let verifierSpawns = 0;
  let mutations = 0;
  let blocks = 0;
  let failReceipts = 0;
  let mainCost = 0;
  let toolCalls = 0;
  let firstMutationStep: number | null = null;
  let position = 0;
  let cwd = "";

  for (const raw of readEntries(file)) {
    const entry = record(raw);
    if (!entry) continue;
    position += 1;
    const type = text(entry.type);

    const spent = spentIn(entry);
    if (spent !== undefined) mainCost += spent;

    if (type === "session") {
      cwd = text(entry.cwd) ?? cwd;
      continue;
    }

    const data = record(entry.data);
    if (type === "custom" && text(entry.customType) === "bsk.verdict") {
      const mode = text(data?.mode);
      if (mode) armed.push(mode);
      continue;
    }

    if (type === "custom" && text(entry.customType) === "tool_execution_start") {
      toolCalls += 1;
      if (MUTATION_TOOLS.has(text(data?.toolName) ?? "")) {
        mutations += 1;
        mutationPositions.push(position);
        if (firstMutationStep === null) firstMutationStep = toolCalls;
      }
      continue;
    }

    // A blocked `session_stop` lands as a core stop-continuation message. Counting the shape
    // beats matching prose: the protocol text and any note *about* the gate also contain it.
    if (type === "custom_message" && text(entry.customType) === STOP_CONTINUATION) {
      const reason = text(entry.content) ?? "";
      if (reason.includes("verdict")) {
        blocks += 1;
        blockPositions.push(position);
        // The gate's own reason text, not the model's prose: a `fail` receipt is the closest thing
        // to a proven catch, and the runtime formats that reason as `verdict is "fail"`.
        if (reason.includes('verdict is "fail"')) failReceipts += 1;
      }
      continue;
    }

    const spawned = verifierTaskSpawns(raw);
    if (spawned.spawns > 0) {
      verifierSpawns += spawned.spawns;
      verifierSpawnPositions.push(position);
      for (const name of spawned.names) verifierNames.add(name);
    }
  }

  const lastArmed = [...armed].reverse().find((mode) => mode !== "off") ?? "off";
  const outcome =
    armed.length === 0 ? "never-armed" : verifierSpawns > 0 ? "verified" : blocks > 0 ? "unverified" : "clean";
  const { agents: agentCost, verifier: verifierCost } = scanChildCosts(sessionFolder(file), verifierNames);
  // Rework: an edit between the block and the next verification. A block answered only by a fresh
  // receipt — no edit in between — is bureaucracy, not a catch.
  const reworkBlocks = blockPositions.filter((block) => {
    const nextSpawn = verifierSpawnPositions.find((spawn) => spawn > block) ?? Number.POSITIVE_INFINITY;
    return mutationPositions.some((mutation) => mutation > block && mutation < nextSpawn);
  }).length;

  return {
    session: path.basename(file, ".jsonl"),
    cwd,
    armed: [lastArmed],
    verifierSpawns,
    mutations,
    blocks,
    outcome,
    mainCost,
    agentCost,
    verifierCost,
    cost: mainCost + agentCost + verifierCost,
    firstMutationStep,
    failReceipts,
    reworkBlocks,
  };
}

/**
 * Subagent run durations, excluding the idle-TTL parking tail.
 *
 * The JSONL keeps writing for 7 minutes after the agent yields: the runtime arms
 * `task.agentIdleTtlMs` (420000 ms) and appends `session_exit` when it parks. That tail is
 * lifecycle, not work, and counting it inflates every run by exactly 7 minutes — and would
 * make any timestamp-based watchdog fire on a parked agent.
 */
function scanDurations(): { runs: RunDuration[]; parked: number } {
  const runs: RunDuration[] = [];
  let parked = 0;

  for (const bucket of fs.readdirSync(SESSIONS, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketPath = path.join(SESSIONS, bucket.name);
    for (const child of fs.readdirSync(bucketPath, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const agentDir = path.join(bucketPath, child.name);
      for (const agentFile of fs.readdirSync(agentDir)) {
        if (!agentFile.endsWith(".jsonl") || agentFile.startsWith("__")) continue;

        const stamps: number[] = [];
        let yieldAt = 0;
        let exited = false;

        for (const raw of readEntries(path.join(agentDir, agentFile))) {
          const entry = record(raw);
          if (!entry) continue;
          if (text(entry.customType) === "session_exit") {
            exited = true;
            continue;
          }
          const stamp = text(entry.timestamp);
          const value = stamp ? Date.parse(stamp) : Number.NaN;
          if (!Number.isFinite(value)) continue;
          stamps.push(value);
          if (text(record(entry.message)?.toolName) === "yield") yieldAt = value;
        }

        if (stamps.length < 3) continue;
        if (exited) parked += 1;
        const end = yieldAt > 0 ? yieldAt : Math.max(...stamps);
        const seconds = (end - Math.min(...stamps)) / 1000;
        if (seconds > 0) runs.push({ agent: agentFile.replace(/\.jsonl$/, ""), seconds });
      }
    }
  }
  return { runs: runs.sort((a, b) => b.seconds - a.seconds), parked };
}

const cwdFilterIndex = process.argv.indexOf("--cwd");
const cwdFilter = cwdFilterIndex >= 0 ? process.argv[cwdFilterIndex + 1] : undefined;
const asJson = process.argv.includes("--json");

const reports: SessionReport[] = [];
for (const bucket of fs.readdirSync(SESSIONS, { withFileTypes: true })) {
  if (!bucket.isDirectory()) continue;
  const bucketPath = path.join(SESSIONS, bucket.name);
  for (const file of fs.readdirSync(bucketPath)) {
    if (!file.endsWith(".jsonl")) continue;
    const report = scanSession(path.join(bucketPath, file));
    if (cwdFilter && !report.cwd.toLowerCase().includes(cwdFilter.toLowerCase())) continue;
    reports.push(report);
  }
}

const durations = scanDurations();
const armedSessions = reports.filter((report) => report.armed.some((mode) => ARMED_TYPES.has(mode)));
const totalVerifierSpawns = reports.reduce((sum, report) => sum + report.verifierSpawns, 0);
const totalBlocks = reports.reduce((sum, report) => sum + report.blocks, 0);

// Capture: what the gate actually caught, as opposed to what it merely cost.
const totalFailReceipts = reports.reduce((sum, report) => sum + report.failReceipts, 0);
const totalReworkBlocks = reports.reduce((sum, report) => sum + report.reworkBlocks, 0);
const unverifiedSessions = armedSessions.filter((report) => report.outcome === "unverified").length;
const stepSamples = armedSessions
  .map((report) => report.firstMutationStep)
  .filter((value): value is number => value !== null)
  .sort((a, b) => a - b);

// Sessions whose transcripts carry usage. Spend is split three ways: main thread, verifier, other subagents.
const costed = armedSessions.filter((report) => report.cost > 0);
const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
const money = (value: number): string => `$${value.toFixed(2)}`;
const sortedCosts = costed.map((report) => report.cost).sort((a, b) => a - b);
const mainCost = sum(costed.map((report) => report.mainCost));
const verifierCost = sum(costed.map((report) => report.verifierCost));
const agentCost = sum(costed.map((report) => report.agentCost));
const totalCost = mainCost + verifierCost + agentCost;

if (asJson) {
  console.log(
    JSON.stringify(
      {
        reports: armedSessions,
        totals: { sessions: reports.length, armedSessions: armedSessions.length, totalVerifierSpawns, totalBlocks, totalCost, mainCost, agentCost, verifierCost, totalFailReceipts, totalReworkBlocks, unverifiedSessions },
        durations: durations.runs,
        parkedRuns: durations.parked,
      },
      null,
      2,
    ),
  );
} else {
  console.log(`sessions scanned: ${reports.length}`);
  console.log(`armed sessions:   ${armedSessions.length}`);
  console.log(`verifier spawns:  ${totalVerifierSpawns}`);
  console.log(`gate blocks:      ${totalBlocks}`);
  const verified = armedSessions.filter((report) => report.outcome === "verified").length;
  if (verified > 0) {
    console.log(`efficiency:       ${(totalVerifierSpawns / verified).toFixed(2)} verifier spawns per verified session`);
  }
  console.log();
  if (armedSessions.length === 0) {
    console.log("No armed session found. Arm with /verdict once, work, then re-run.");
  } else {
    console.log("session                              mode   verifier  blocks  edits  outcome     cost");
    for (const report of armedSessions.sort((a, b) => b.verifierSpawns - a.verifierSpawns)) {
      console.log(
        `${report.session.slice(0, 36).padEnd(36)} ${report.armed.join(",").padEnd(6)} ${String(report.verifierSpawns).padStart(8)} ${String(report.blocks).padStart(7)} ${String(report.mutations).padStart(6)}  ${report.outcome.padEnd(10)} ${money(report.cost).padStart(8)}`,
      );
    }
  }

  if (armedSessions.length > 0) {
    const unverifiedRate = ((100 * unverifiedSessions) / armedSessions.length).toFixed(0);
    console.log();
    console.log(`capture (armed sessions: ${armedSessions.length}):`);
    console.log(`  receipts that failed:      ${totalFailReceipts}   (blocks citing verdict "fail")`);
    console.log(
      `  blocks followed by rework: ${totalReworkBlocks}/${totalBlocks}   (an edit after the block, not just a fresh receipt)`,
    );
    console.log(`  unverified rate:           ${unverifiedRate}% (${unverifiedSessions}/${armedSessions.length})`);
    console.log(
      `  steps to first mutation:   ${stepSamples.length > 0 ? `p50 ${at(stepSamples, 50)}` : "n/a"} (n=${stepSamples.length})`,
    );
  }

  if (costed.length === 0) {
    console.log("\nNo session with usage recorded.");
  } else {
    // Overhead counts the verifier only: turns spent reworking after a block cannot be attributed to the gate.
    const verifiedGroup = costed.filter((report) => report.outcome === "verified");
    const unverifiedGroup = costed.filter((report) => report.outcome === "unverified");
    const meanOf = (group: SessionReport[]): string =>
      group.length === 0 ? "n/a" : money(sum(group.map((report) => report.cost)) / group.length);
    const overhead = totalCost > 0 ? (100 * verifierCost) / totalCost : 0;
    console.log();
    console.log(`cost (armed sessions with usage: ${costed.length}):`);
    console.log(`  total ${money(totalCost)}   main ${money(mainCost)}   subagents ${money(agentCost + verifierCost)}`);
    console.log(
      `  per session: p50 ${money(at(sortedCosts, 50))}   p90 ${money(at(sortedCosts, 90))}   max ${money(sortedCosts[sortedCosts.length - 1])}`,
    );
    console.log(`  verifier ${money(verifierCost)} -> ${overhead.toFixed(1)}% of armed spend`);
    console.log(
      `  mean session: verified ${meanOf(verifiedGroup)} (n=${verifiedGroup.length})   unverified ${meanOf(unverifiedGroup)} (n=${unverifiedGroup.length})`,
    );
    console.log(`  jq cross-check: jq -s '[.[].message.usage.cost.total // empty] | add' <transcript>.jsonl`);
  }

  if (durations.runs.length === 0) {
    console.log("\nNo subagent runs with a usable duration were found.");
  } else {
    const seconds = durations.runs.map((run) => run.seconds).sort((a, b) => a - b);
    console.log();
    console.log(`subagent runs measured: ${seconds.length}   (parked after yield: ${durations.parked})`);
    console.log(`  durations end at the yield; the 7 min idle-TTL park tail is excluded`);
    console.log(
      `  p50 ${(at(seconds, 50) / 60).toFixed(1)} min   p90 ${(at(seconds, 90) / 60).toFixed(1)} min   p95 ${(at(seconds, 95) / 60).toFixed(1)} min   max ${(seconds[seconds.length - 1] / 60).toFixed(1)} min`,
    );
    console.log("  task.maxRuntimeMs cap would abort:");
    for (const cap of [10, 15, 20, 30, 45]) {
      const killed = seconds.filter((value) => value > cap * 60).length;
      console.log(
        `    ${String(cap).padStart(2)} min -> ${String(killed).padStart(2)}/${seconds.length} runs (${((100 * killed) / seconds.length).toFixed(1)}%)`,
      );
    }
  }
}
