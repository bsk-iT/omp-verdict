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
};

type RunDuration = { agent: string; seconds: number };

/** JSONL lands here as untrusted blobs, so every read goes through a narrowing accessor. */
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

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

/** Task tool calls whose arguments name the verifier agent, flat or batched. */
function countsVerifierSpawn(entry: unknown): boolean {
  const content = list(record(record(entry)?.message)?.content);
  return content.some((block) => {
    const call = record(block);
    if (!call) return false;
    const kind = text(call.type);
    if (kind !== "toolCall" && kind !== "tool_use") return false;
    if (text(call.name) !== "task") return false;
    const args = record(call.arguments);
    if (!args) return false;
    if (text(args.agent) === "verifier") return true;
    return list(args.tasks).some((item) => text(record(item)?.agent) === "verifier");
  });
}

function scanSession(file: string): SessionReport {
  const armed: string[] = [];
  let verifierSpawns = 0;
  let mutations = 0;
  let blocks = 0;
  let cwd = "";

  for (const raw of readEntries(file)) {
    const entry = record(raw);
    if (!entry) continue;
    const type = text(entry.type);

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
      if (MUTATION_TOOLS.has(text(data?.toolName) ?? "")) mutations += 1;
      continue;
    }

    // A blocked `session_stop` lands as a core stop-continuation message. Counting the shape
    // beats matching prose: the protocol text and any note *about* the gate also contain it.
    if (type === "custom_message" && text(entry.customType) === STOP_CONTINUATION) {
      if ((text(entry.content) ?? "").includes("verdict")) blocks += 1;
      continue;
    }

    if (countsVerifierSpawn(raw)) verifierSpawns += 1;
  }

  const lastArmed = [...armed].reverse().find((mode) => mode !== "off") ?? "off";
  const outcome =
    armed.length === 0 ? "never-armed" : verifierSpawns > 0 ? "verified" : blocks > 0 ? "unverified" : "clean";

  return { session: path.basename(file, ".jsonl"), cwd, armed: [lastArmed], verifierSpawns, mutations, blocks, outcome };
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

if (asJson) {
  console.log(
    JSON.stringify(
      {
        reports: armedSessions,
        totals: { sessions: reports.length, armedSessions: armedSessions.length, totalVerifierSpawns, totalBlocks },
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
    console.log("session                              mode   verifier  blocks  edits  outcome");
    for (const report of armedSessions.sort((a, b) => b.verifierSpawns - a.verifierSpawns)) {
      console.log(
        `${report.session.slice(0, 36).padEnd(36)} ${report.armed.join(",").padEnd(6)} ${String(report.verifierSpawns).padStart(8)} ${String(report.blocks).padStart(7)} ${String(report.mutations).padStart(6)}  ${report.outcome}`,
      );
    }
  }

  if (durations.runs.length === 0) {
    console.log("\nNo subagent runs with a usable duration were found.");
  } else {
    const seconds = durations.runs.map((run) => run.seconds).sort((a, b) => a - b);
    const at = (percent: number): number =>
      seconds[Math.min(Math.floor((percent / 100) * seconds.length), seconds.length - 1)];
    console.log();
    console.log(`subagent runs measured: ${seconds.length}   (parked after yield: ${durations.parked})`);
    console.log(`  durations end at the yield; the 7 min idle-TTL park tail is excluded`);
    console.log(
      `  p50 ${(at(50) / 60).toFixed(1)} min   p90 ${(at(90) / 60).toFixed(1)} min   p95 ${(at(95) / 60).toFixed(1)} min   max ${(seconds[seconds.length - 1] / 60).toFixed(1)} min`,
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
