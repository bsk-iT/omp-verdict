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
import { fileURLToPath } from "node:url";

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
  usage: { main: UsageBucket; executors: UsageBucket; verifier: UsageBucket; ambiguous: UsageBucket; total: UsageBucket };
  usageByModel: ModelUsage[];
  delegations: DelegationRun[];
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
type Role = "main" | "executor" | "verifier" | "ambiguous";
type Route = "bulk-read" | "code-write" | "unlabeled" | "unmatched";
type RouteKind = "bulk-read" | "code-write";
/** Token counts exactly as recorded; `null` means no message reported the field (never a measured zero). */
type TokenCounts = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; totalTokens: number | null };
type UsageBucket = {
  costUsd: number | null;
  tokens: TokenCounts;
  coverage: Record<keyof TokenCounts, number>;
  messagesWithUsage: number;
  messagesWithCost: number;
};
type ModelUsage = { model: string; role: Role; route: Route | null; usage: UsageBucket };
type DelegationRun = {
  role: Role;
  agent: string | null;
  agentInvalid: boolean;
  route: Route;
  requested: RouteKind | null;
  requestInvalid: boolean;
  effectiveAgent: string | null;
  effectiveRoute: RouteKind | null;
  ambiguous: boolean;
  matched: boolean;
  model: string | null;
  models: string[];
  usage: UsageBucket;
  seconds: number | null;
  endKind: "yield" | "last-entry" | null;
  parked: boolean;
  postBlock: boolean | null;
};
type SpawnStatus = "matched" | "unmatched" | "ambiguous" | "unnamed";
type SpawnInfo = {
  agent: string | null;
  agentInvalid: boolean;
  name: string | null;
  requested: RouteKind | null;
  requestInvalid: boolean;
  effectiveAgent: string | null;
  effectiveRoute: RouteKind | null;
  at: number | null;
  status: SpawnStatus;
};
export type SessionScan = { report: SessionReport; spawns: SpawnInfo[]; childNames: Set<string> };

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
const emptyBucket = (): UsageBucket => ({
  costUsd: null,
  tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, totalTokens: null },
  coverage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  messagesWithUsage: 0,
  messagesWithCost: 0,
});
const usageOf = (entry: unknown): Record<string, unknown> | undefined => record(record(record(entry)?.message)?.usage);
const stampOf = (entry: Record<string, unknown>): number | null => {
  const stamp = text(entry.timestamp);
  const value = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(value) ? value : null;
};
/** Transcript strings are external data: only bare identifiers may be republished as agent/model. */
const SAFE_AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/;
const validAgent = (value: unknown): { agent: string | null; invalid: boolean } => {
  const raw = text(value);
  if (raw === undefined) return { agent: null, invalid: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { agent: null, invalid: false };
  return SAFE_AGENT.test(trimmed) ? { agent: trimmed, invalid: false } : { agent: null, invalid: true };
};
/** Absolute or drive-relative paths (either separator, UNC/root-relative included) are never model ids. */
const looksLikePath = (value: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(value) || /^[A-Za-z]:(?![\\/])/.test(value) || /^[\\/]/.test(value);
const modelOf = (entry: unknown): string | null => {
  const message = record(record(entry)?.message);
  const provider = text(message?.provider)?.trim();
  const model = text(message?.model)?.trim();
  if (!provider || !model || !SAFE_PROVIDER.test(provider) || !SAFE_MODEL.test(model) || model.includes("://") || looksLikePath(model)) return null;
  return `${provider}/${model}`;
};
function addUsage(bucket: UsageBucket, usage: Record<string, unknown>): void {
  bucket.messagesWithUsage += 1;
  for (const field of TOKEN_FIELDS) {
    const value = number(usage[field]);
    if (value !== undefined) {
      bucket.tokens[field] = (bucket.tokens[field] ?? 0) + value;
      bucket.coverage[field] += 1;
    }
  }
  const spent = number(record(usage.cost)?.total);
  if (spent !== undefined) {
    bucket.costUsd = (bucket.costUsd ?? 0) + spent;
    bucket.messagesWithCost += 1;
  }
}
function mergeInto(target: UsageBucket, source: UsageBucket): UsageBucket {
  if (source.costUsd !== null) target.costUsd = (target.costUsd ?? 0) + source.costUsd;
  for (const field of TOKEN_FIELDS) {
    if (source.tokens[field] !== null) target.tokens[field] = (target.tokens[field] ?? 0) + source.tokens[field]!;
    target.coverage[field] += source.coverage[field];
  }
  target.messagesWithUsage += source.messagesWithUsage;
  target.messagesWithCost += source.messagesWithCost;
  return target;
}
const bucketFor = (map: Map<string, UsageBucket>, key: string): UsageBucket => {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = emptyBucket();
    map.set(key, bucket);
  }
  return bucket;
};
const fmtCost = (value: number | null): string => (value === null ? "n/a" : `$${value.toFixed(2)}`);
const fmtCount = (value: number | null): string => (value === null ? "n/a" : String(value));
const fmtMin = (seconds: number | null): string => (seconds === null ? "n/a" : `${(seconds / 60).toFixed(1)} min`);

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

/** One child transcript: usage, effective models, and work time ending at the yield (park tail excluded). */
function scanChildFile(file: string): {
  usage: UsageBucket;
  byModel: Map<string, UsageBucket>;
  models: string[];
  seconds: number | null;
  endKind: "yield" | "last-entry" | null;
  parked: boolean;
  startAt: number | null;
} {
  const usage = emptyBucket();
  const byModel = new Map<string, UsageBucket>();
  const models = new Set<string>();
  const stamps: number[] = [];
  let yieldAt: number | null = null;
  let yieldUntimed = false;
  let parked = false;
  for (const raw of readEntries(file)) {
    const entry = record(raw);
    if (!entry) continue;
    if (text(entry.customType) === "session_exit") {
      parked = true;
      continue;
    }
    const stamp = stampOf(entry);
    if (text(record(entry.message)?.toolName) === "yield") {
      // A yield with no usable timestamp makes the delivery time unknown — never the last timed entry.
      yieldAt = stamp;
      yieldUntimed = stamp === null;
    }
    if (stamp !== null) stamps.push(stamp);
    const model = modelOf(raw);
    if (model) models.add(model);
    const recorded = usageOf(raw);
    if (recorded) {
      addUsage(usage, recorded);
      addUsage(bucketFor(byModel, model ?? "(unknown)"), recorded);
    }
  }
  const endKind = yieldUntimed || stamps.length < 2 ? null : yieldAt !== null ? "yield" : "last-entry";
  const seconds =
    endKind === null ? null : (((endKind === "yield" ? (yieldAt as number) : Math.max(...stamps)) - Math.min(...stamps)) / 1000);
  return { usage, byModel, models: [...models].sort(), seconds, endKind, parked, startAt: stamps.length > 0 ? Math.min(...stamps) : null };
}

/** Effective model with the most usage-bearing messages (ties: higher measured cost, then name). */
function dominantModel(byModel: Map<string, UsageBucket>): string | null {
  let best: string | null = null;
  for (const [model, bucket] of byModel) {
    if (model === "(unknown)") continue;
    const current = best === null ? undefined : byModel.get(best);
    if (
      !current ||
      bucket.messagesWithUsage > current.messagesWithUsage ||
      (bucket.messagesWithUsage === current.messagesWithUsage && (bucket.costUsd ?? -1) > (current.costUsd ?? -1))
    ) {
      best = model;
    }
  }
  return best;
}

const ROUTE_BULK_READ = "Maestro route: bulk-read";
const ROUTE_CODE_WRITE = "Maestro route: code-write";
const hasInterpolation = (value: string): boolean => /\$\{|\$\(|`|%[A-Za-z_][A-Za-z0-9_]*%/.test(value);

/**
 * Reference form/containment check without touching project disk (offline measurement):
 * concrete, no interpolation/placeholder/control, no `..` segment, no UNC, no
 * drive-relative; absolute values must sit strictly inside the declared root. Existence
 * and symlink escape are dispatch-time checks of the Maestro, not re-askable offline.
 */
function referenceFormOk(reference: string, rootValue: string): boolean {
  if (
    !reference ||
    hasInterpolation(reference) ||
    [...reference].some((ch) => { const code = ch.charCodeAt(0); return code < 32 || (code >= 127 && code <= 159); }) ||
    /^<.*>$/.test(reference) ||
    reference.split(/[\\/]/).includes("..") ||
    /^[\\/][\\/]/.test(reference) ||
    /^[A-Za-z]:(?![\\/])/.test(reference)
  ) {
    return false;
  }
  const normalize = (value: string): string => {
    const drive = /^[A-Za-z]:/.test(value);
    const parts = value.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
    const joined = parts.join("/");
    return drive ? joined.toLowerCase() : `/${joined}`;
  };
  const rootNorm = normalize(rootValue);
  if (/^[A-Za-z]:[\\/]/.test(reference) || /^\/(?![\\/])/.test(reference)) {
    return normalize(reference).startsWith(`${rootNorm}/`);
  }
  // Root-relative (`\outside\gen.txt`): resolves against the declared root's drive,
  // exactly like path.resolve at dispatch — inside only if it lands under the root.
  if (/^[\\/]/.test(reference)) {
    const drive = /^([A-Za-z]):/.exec(rootValue)?.[1];
    if (drive) return normalize(`${drive}:${reference}`).startsWith(`${rootNorm}/`);
    return reference.startsWith("/") && normalize(reference).startsWith(`${rootNorm}/`);
  }
  return true;
}

/**
 * Requested route, positional contract only: line 1 `Project root: <abs>`, line 2 exactly
 * the marker, line 3 exactly `Reference: <concrete>` for code-write. Text is `task`, or the
 * first step's text for stepped items; any other marker occurrence (examples included),
 * duplicates or conflicts parse to no valid request. No project disk is consulted.
 */
function requestedRouteOf(item: Record<string, unknown>): { requested: RouteKind | null; invalid: boolean } {
  const task = text(item.task);
  const steps = Array.isArray(item.steps) && item.steps.every((step) => typeof step === "string") ? (item.steps as string[]) : null;
  const joined =
    task !== undefined && steps === null && item.steps === undefined
      ? task
      : task === undefined && item.task === undefined && steps !== null && steps.length > 0
        ? steps[0]
        : null;
  const searchText = [
    joined ?? "",
    text(item.task) ?? "",
    ...(Array.isArray(item.steps) ? item.steps.filter((step): step is string => typeof step === "string") : []),
  ].join("\n");
  const markerPresent = searchText.includes(ROUTE_BULK_READ) || searchText.includes(ROUTE_CODE_WRITE);
  if (joined === null) return { requested: null, invalid: markerPresent };
  const lines = joined.split(/\r?\n/).map((line) => line.trim());
  const rootLine = lines[0] ?? "";
  const rootValue = rootLine.startsWith("Project root:") ? rootLine.slice("Project root:".length).trim() : "";
  const rootOk =
    (/^[A-Za-z]:[\\/]/.test(rootValue) || /^\/(?![\\/])\S/.test(rootValue)) &&
    !rootValue.split(/[\\/]/).includes("..") &&
    !hasInterpolation(rootValue);
  const kind: RouteKind | null =
    lines[1] === ROUTE_BULK_READ ? "bulk-read" : lines[1] === ROUTE_CODE_WRITE ? "code-write" : null;
  // Duplicates sweep every step, not only the header step: a second marker or extra
  // Reference in any later step invalidates the header request.
  const allLines = (steps ?? [joined]).flatMap((value) => value.split(/\r?\n/)).map((line) => line.trim());
  const markerLines = allLines.filter((line) => line === ROUTE_BULK_READ || line === ROUTE_CODE_WRITE).length;
  const referenceLines = allLines.filter((line) => line.startsWith("Reference:")).length;
  if (kind === null || !rootOk || markerLines !== 1) return { requested: null, invalid: markerPresent };
  if (kind === "bulk-read" && referenceLines > 0) return { requested: null, invalid: true };
  if (kind === "code-write") {
    const line3 = lines[2] ?? "";
    const reference = line3.startsWith("Reference:") ? line3.slice("Reference:".length).trim() : "";
    if (referenceLines !== 1 || !referenceFormOk(reference, rootValue)) return { requested: null, invalid: true };
  }
  return { requested: kind, invalid: false };
}


/** Every `task` spawn in one entry, flat or batched. Prompt text is matched for the marker, never kept. */
function taskSpawns(entry: unknown): SpawnInfo[] {
  const out: SpawnInfo[] = [];
  const at = stampOf(record(entry) ?? {});
  for (const block of list(record(record(entry)?.message)?.content)) {
    const call = record(block);
    if (!call) continue;
    const kind = text(call.type);
    if (kind !== "toolCall" && kind !== "tool_use") continue;
    if (text(call.name) !== "task") continue;
    const args = record(call.arguments);
    if (!args) continue;
    const items = Array.isArray(args.tasks)
      ? list(args.tasks).flatMap((item) => {
          const task = record(item);
          return task ? [task] : [];
        })
      : [args];
    // Persisted arguments already carry the final observed profile; nothing is reconstructed.
    for (const item of items) {
      const { agent, invalid: agentInvalid } = validAgent(item.agent);
      const name = text(item.name);
      if (!agent && !agentInvalid && !name && text(item.task) === undefined && list(item.steps).length === 0) continue;
      const { requested, invalid: requestInvalid } = requestedRouteOf(item);
      out.push({
        agent,
        agentInvalid,
        name: name ?? null,
        requested,
        requestInvalid,
        effectiveAgent: agent,
        effectiveRoute: agent === "scout" ? "bulk-read" : agent === "sonic" ? "code-write" : null,
        at,
        status: "unnamed",
      });
    }
  }
  return out;
}

export function scanSession(file: string): SessionScan {
  const armed: string[] = [];
  const verifierNames = new Set<string>();
  const blockPositions: number[] = [];
  const blockTimes: (number | null)[] = [];
  const mutationPositions: number[] = [];
  const verifierSpawnPositions: number[] = [];
  const verifierSpawnTimes: (number | null)[] = [];
  const spawns: SpawnInfo[] = [];
  const mainUsage = emptyBucket();
  const mainByModel = new Map<string, UsageBucket>();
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
    const recorded = usageOf(raw);
    if (recorded) {
      addUsage(mainUsage, recorded);
      addUsage(bucketFor(mainByModel, modelOf(raw) ?? "(unknown)"), recorded);
    }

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
        blockTimes.push(stampOf(entry));
        // The gate's own reason text, not the model's prose: a `fail` receipt is the closest thing
        // to a proven catch, and the runtime formats that reason as `verdict is "fail"`.
        if (reason.includes('verdict is "fail"')) failReceipts += 1;
      }
      continue;
    }

    for (const spawn of taskSpawns(raw)) {
      spawns.push(spawn);
      if (spawn.agent !== "verifier") continue;
      verifierSpawns += 1;
      verifierSpawnPositions.push(position);
      verifierSpawnTimes.push(spawn.at);
      if (spawn.name) verifierNames.add(spawn.name);
    }
  }

  const lastArmed = [...armed].reverse().find((mode) => mode !== "off") ?? "off";
  const outcome =
    armed.length === 0 ? "never-armed" : verifierSpawns > 0 ? "verified" : blocks > 0 ? "unverified" : "clean";
  // Child transcripts live in the session folder, one per spawn. Only a name claimed by
  // exactly one spawn may match its transcript; homonyms stay ambiguous and match nothing.
  const nameCounts = new Map<string, number>();
  for (const spawn of spawns) {
    if (spawn.name) nameCounts.set(spawn.name, (nameCounts.get(spawn.name) ?? 0) + 1);
  }
  const uniqueSpawnsByName = new Map<string, SpawnInfo>();
  for (const spawn of spawns) {
    if (spawn.name && nameCounts.get(spawn.name) === 1) uniqueSpawnsByName.set(spawn.name, spawn);
  }
  type InternalRun = DelegationRun & { startAt: number | null; byModel: Map<string, UsageBucket> };
  const childRuns: InternalRun[] = [];
  const childNames = new Set<string>();
  const folder = sessionFolder(file);
  if (fs.existsSync(folder)) {
    for (const child of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
      const childName = child.name.replace(/\.jsonl$/, "");
      childNames.add(childName);
      const scanned = scanChildFile(path.join(folder, child.name));
      const ambiguous = (nameCounts.get(childName) ?? 0) > 1;
      const spawn = ambiguous ? undefined : uniqueSpawnsByName.get(childName);
      childRuns.push({
        role: ambiguous ? "ambiguous" : verifierNames.has(childName) ? "verifier" : "executor",
        agent: spawn?.agent ?? null,
        agentInvalid: spawn?.agentInvalid ?? false,
        route: spawn?.effectiveRoute ?? "unmatched",
        requested: spawn?.requested ?? null,
        requestInvalid: spawn?.requestInvalid ?? false,
        effectiveAgent: spawn?.effectiveAgent ?? null,
        effectiveRoute: spawn?.effectiveRoute ?? null,
        ambiguous,
        matched: spawn !== undefined,
        model: dominantModel(scanned.byModel),
        models: scanned.models,
        usage: scanned.usage,
        seconds: scanned.seconds,
        endKind: scanned.endKind,
        parked: scanned.parked,
        postBlock: null,
        startAt: scanned.startAt,
        byModel: scanned.byModel,
      });
    }
  }
  for (const spawn of spawns) {
    spawn.status =
      !spawn.name ? "unnamed" : (nameCounts.get(spawn.name) ?? 0) > 1 ? "ambiguous" : childNames.has(spawn.name) ? "matched" : "unmatched";
  }
  // Post-block run: started after a gate block, before the next verifier spawn. Timing only —
  // `null` when any needed timestamp is missing, never guessed as false.
  const timesKnown = blockTimes.every((time) => time !== null) && verifierSpawnTimes.every((time) => time !== null);
  for (const run of childRuns) {
    if (run.startAt === null || !timesKnown) continue;
    const start = run.startAt;
    run.postBlock = (blockTimes as number[]).some(
      (block) => block < start && start < ((verifierSpawnTimes as number[]).find((spawn) => spawn > block) ?? Number.POSITIVE_INFINITY),
    );
  }
  const executorsUsage = emptyBucket();
  const verifierUsage = emptyBucket();
  const ambiguousUsage = emptyBucket();
  for (const run of childRuns) {
    mergeInto(run.role === "verifier" ? verifierUsage : run.role === "ambiguous" ? ambiguousUsage : executorsUsage, run.usage);
  }
  const totalUsage = mergeInto(
    mergeInto(mergeInto(mergeInto(emptyBucket(), mainUsage), executorsUsage), verifierUsage),
    ambiguousUsage,
  );
  const usageByModel: ModelUsage[] = [];
  for (const [model, usage] of mainByModel) usageByModel.push({ model, role: "main", route: null, usage });
  for (const run of childRuns) {
    for (const [model, usage] of run.byModel) usageByModel.push({ model, role: run.role, route: run.effectiveRoute, usage });
  }
  const agentCost = childRuns.filter((run) => run.role === "executor").reduce((sum, run) => sum + (run.usage.costUsd ?? 0), 0);
  const verifierCost = childRuns.filter((run) => run.role === "verifier").reduce((sum, run) => sum + (run.usage.costUsd ?? 0), 0);
  // Rework: an edit between the block and the next verification. A block answered only by a fresh
  // receipt — no edit in between — is bureaucracy, not a catch.
  const reworkBlocks = blockPositions.filter((block) => {
    const nextSpawn = verifierSpawnPositions.find((spawn) => spawn > block) ?? Number.POSITIVE_INFINITY;
    return mutationPositions.some((mutation) => mutation > block && mutation < nextSpawn);
  }).length;

  return {
    report: {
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
      usage: { main: mainUsage, executors: executorsUsage, verifier: verifierUsage, ambiguous: ambiguousUsage, total: totalUsage },
      usageByModel,
      delegations: childRuns.map(({ startAt: _startAt, byModel: _byModel, ...run }) => run),
    },
    spawns,
    childNames,
  };
}

export type RequestedRouteSummary = {
  route: RouteKind;
  validSpawns: number;
  executedRuns: number;
  unmatchedSpawns: number;
  ambiguousSpawns: number;
  unnamedSpawns: number;
  usage: UsageBucket;
  work: { runsWithDuration: number; totalSeconds: number | null; p50Seconds: number | null; p90Seconds: number | null };
  postBlockRuns: number;
  reworkEvaluatedRuns: number;
};
export type EffectiveRouteSummary = {
  route: RouteKind | "none" | "unmatched" | "ambiguous";
  runs: number;
  usage: UsageBucket;
  work: { runsWithDuration: number; totalSeconds: number | null; p50Seconds: number | null; p90Seconds: number | null };
  postBlockRuns: number;
  reworkEvaluatedRuns: number;
};
const workOf = (runs: DelegationRun[]) => {
  const seconds = runs
    .map((run) => run.seconds)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  return {
    runsWithDuration: seconds.length,
    totalSeconds: seconds.length > 0 ? seconds.reduce((sum, value) => sum + value, 0) : null,
    p50Seconds: seconds.length > 0 ? at(seconds, 50) : null,
    p90Seconds: seconds.length > 0 ? at(seconds, 90) : null,
  };
};
const usageOfRuns = (runs: DelegationRun[]): UsageBucket => {
  const usage = emptyBucket();
  for (const run of runs) mergeInto(usage, run.usage);
  return usage;
};

/**
 * Requested vs effective aggregates over scanned sessions. Requested is the syntactically
 * valid marker; effective is only the profile observed in the persisted final arguments
 * paired with a uniquely matched child transcript. No child means no correspondence —
 * never a claim of failure or non-execution.
 */
export type DelegationSummary = {
  byRequested: RequestedRouteSummary[];
  byEffective: EffectiveRouteSummary[];
  byAgentRequested: { agent: string; requested: RouteKind | "invalid" | "none"; spawns: number }[];
  usage: { main: UsageBucket; executors: UsageBucket; verifier: UsageBucket; ambiguous: UsageBucket; total: UsageBucket };
  byModel: ModelUsage[];
  invalidMarkerSpawns: number;
  runs: DelegationRun[];
};

export function buildDelegationSummary(scans: SessionScan[]): DelegationSummary {
  const runs = scans.flatMap((scan) => scan.report.delegations);
  const executorRuns = runs.filter((run) => run.role === "executor");
  const allSpawns = scans.flatMap((scan) => scan.spawns);
  const executorSpawns = allSpawns.filter((spawn) => spawn.agent !== "verifier");
  const byRequested: RequestedRouteSummary[] = (["bulk-read", "code-write"] as RouteKind[]).map((route) => {
    const valid = executorSpawns.filter((spawn) => spawn.requested === route);
    const executed = executorRuns.filter((run) => run.requested === route && run.effectiveRoute === route);
    return {
      route,
      validSpawns: valid.length,
      executedRuns: executed.length,
      unmatchedSpawns: valid.filter((spawn) => spawn.status === "unmatched").length,
      ambiguousSpawns: valid.filter((spawn) => spawn.status === "ambiguous").length,
      unnamedSpawns: valid.filter((spawn) => spawn.status === "unnamed").length,
      usage: usageOfRuns(executed),
      work: workOf(executed),
      postBlockRuns: executed.filter((run) => run.postBlock === true).length,
      reworkEvaluatedRuns: executed.filter((run) => run.postBlock !== null).length,
    };
  });
  const byEffective: EffectiveRouteSummary[] = (
    ["bulk-read", "code-write", "none", "unmatched", "ambiguous"] as EffectiveRouteSummary["route"][]
  ).map((route) => {
    const routeRuns =
      route === "ambiguous"
        ? runs.filter((run) => run.ambiguous)
        : route === "unmatched"
          ? executorRuns.filter((run) => !run.matched && !run.ambiguous)
          : executorRuns.filter((run) => (run.effectiveRoute ?? "none") === route && (route !== "none" || run.matched));
    return {
      route,
      runs: routeRuns.length,
      usage: usageOfRuns(routeRuns),
      work: workOf(routeRuns),
      postBlockRuns: routeRuns.filter((run) => run.postBlock === true).length,
      reworkEvaluatedRuns: routeRuns.filter((run) => run.postBlock !== null).length,
    };
  });
  const agentRequested = new Map<string, { agent: string; requested: RouteKind | "invalid" | "none"; spawns: number }>();
  for (const spawn of allSpawns) {
    const agent = spawn.agent ?? (spawn.agentInvalid ? "(invalid)" : "(none)");
    const requested = spawn.requested ?? (spawn.requestInvalid ? "invalid" : "none");
    const key = `${agent}\u0000${requested}`;
    const row = agentRequested.get(key) ?? { agent, requested, spawns: 0 };
    row.spawns += 1;
    agentRequested.set(key, row);
  }
  const byAgentRequested = [...agentRequested.values()].sort(
    (a, b) => b.spawns - a.spawns || a.agent.localeCompare(b.agent) || a.requested.localeCompare(b.requested),
  );
  const usage = {
    main: emptyBucket(),
    executors: emptyBucket(),
    verifier: emptyBucket(),
    ambiguous: emptyBucket(),
    total: emptyBucket(),
  };
  const byModelMap = new Map<string, ModelUsage>();
  for (const scan of scans) {
    mergeInto(usage.main, scan.report.usage.main);
    mergeInto(usage.executors, scan.report.usage.executors);
    mergeInto(usage.verifier, scan.report.usage.verifier);
    mergeInto(usage.ambiguous, scan.report.usage.ambiguous);
    for (const row of scan.report.usageByModel) {
      const key = `${row.model}\u0000${row.role}\u0000${row.route ?? ""}`;
      const merged = byModelMap.get(key) ?? { model: row.model, role: row.role, route: row.route, usage: emptyBucket() };
      mergeInto(merged.usage, row.usage);
      byModelMap.set(key, merged);
    }
  }
  mergeInto(usage.total, usage.main);
  mergeInto(usage.total, usage.executors);
  mergeInto(usage.total, usage.verifier);
  mergeInto(usage.total, usage.ambiguous);
  const byModel = [...byModelMap.values()].sort(
    (a, b) => (b.usage.costUsd ?? -1) - (a.usage.costUsd ?? -1) || a.model.localeCompare(b.model),
  );
  const invalidMarkerSpawns = executorSpawns.filter((spawn) => spawn.requestInvalid && spawn.requested === null).length;
  return { byRequested, byEffective, byAgentRequested, usage, byModel, invalidMarkerSpawns, runs };
}
/**
 * Subagent run durations, excluding the idle-TTL parking tail.
 *
 * The JSONL keeps writing for 7 minutes after the agent yields: the runtime arms
 * `task.agentIdleTtlMs` (420000 ms) and appends `session_exit` when it parks. That tail is
 * lifecycle, not work, and counting it inflates every run by exactly 7 minutes — and would
 * make any timestamp-based watchdog fire on a parked agent.
 */
function scanDurations(sessionsDir: string = SESSIONS): { runs: RunDuration[]; parked: number } {
  const runs: RunDuration[] = [];
  let parked = 0;

  for (const bucket of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketPath = path.join(sessionsDir, bucket.name);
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

function main(): void {
const cwdFilterIndex = process.argv.indexOf("--cwd");
const cwdFilter = cwdFilterIndex >= 0 ? process.argv[cwdFilterIndex + 1] : undefined;
const asJson = process.argv.includes("--json");

const scans: SessionScan[] = [];
const reports: SessionReport[] = [];
for (const bucket of fs.readdirSync(SESSIONS, { withFileTypes: true })) {
  if (!bucket.isDirectory()) continue;
  const bucketPath = path.join(SESSIONS, bucket.name);
  for (const file of fs.readdirSync(bucketPath)) {
    if (!file.endsWith(".jsonl")) continue;
    const scan = scanSession(path.join(bucketPath, file));
    if (cwdFilter && !scan.report.cwd.toLowerCase().includes(cwdFilter.toLowerCase())) continue;
    scans.push(scan);
    reports.push(scan.report);
  }
}

const durations = scanDurations();
const delegationSummary = buildDelegationSummary(scans);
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
        delegations: delegationSummary,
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

  console.log();
  console.log(`requested routes (scanned sessions: ${scans.length}; verifier separate):`);
  if (delegationSummary.runs.length === 0 && delegationSummary.byAgentRequested.length === 0) {
    console.log("  no delegations found");
  } else {
    for (const row of delegationSummary.byRequested) {
      console.log(
        `  ${row.route}: valid ${row.validSpawns} executed ${row.executedRuns} unmatched ${row.unmatchedSpawns} ambiguous ${row.ambiguousSpawns} unnamed ${row.unnamedSpawns}`,
      );
      console.log(
        `    executed cost ${fmtCost(row.usage.costUsd)} work p50 ${fmtMin(row.work.p50Seconds)} sum ${fmtMin(row.work.totalSeconds)} (n=${row.work.runsWithDuration}) post-block ${row.postBlockRuns}/${row.reworkEvaluatedRuns}`,
      );
      console.log(
        `    tokens in ${fmtCount(row.usage.tokens.input)} out ${fmtCount(row.usage.tokens.output)} cacheRead ${fmtCount(row.usage.tokens.cacheRead)} cacheWrite ${fmtCount(row.usage.tokens.cacheWrite)} total ${fmtCount(row.usage.tokens.totalTokens)} (usage messages ${row.usage.messagesWithUsage})`,
      );
    }
    console.log(`  invalid marker spawns: ${delegationSummary.invalidMarkerSpawns}`);
    console.log("  effective executed runs:");
    for (const row of delegationSummary.byEffective) {
      console.log(
        `    ${row.route}: runs ${row.runs} cost ${fmtCost(row.usage.costUsd)} work p50 ${fmtMin(row.work.p50Seconds)} sum ${fmtMin(row.work.totalSeconds)} (n=${row.work.runsWithDuration}) post-block ${row.postBlockRuns}/${row.reworkEvaluatedRuns}`,
      );
    }
    if (delegationSummary.byAgentRequested.length > 0) {
      console.log(
        `  observed agent x requested (spawns): ${delegationSummary.byAgentRequested.map((row) => `${row.agent}/${row.requested}=${row.spawns}`).join(" ")}`,
      );
    }
  }
  const roleUsage = delegationSummary.usage;
  console.log(
    `usage by role (all scanned): main ${fmtCost(roleUsage.main.costUsd)} executors ${fmtCost(roleUsage.executors.costUsd)} verifier ${fmtCost(roleUsage.verifier.costUsd)} ambiguous ${fmtCost(roleUsage.ambiguous.costUsd)} total ${fmtCost(roleUsage.total.costUsd)}`,
  );
  for (const row of delegationSummary.byModel) {
    console.log(
      `  ${row.model} [${row.role}${row.route ? `/${row.route}` : ""}] ${fmtCost(row.usage.costUsd)} in ${fmtCount(row.usage.tokens.input)} out ${fmtCount(row.usage.tokens.output)} cacheRead ${fmtCount(row.usage.tokens.cacheRead)} cacheWrite ${fmtCount(row.usage.tokens.cacheWrite)}`,
    );
  }
}
}

const entryPoint = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryPoint === path.resolve(fileURLToPath(import.meta.url))) main();
