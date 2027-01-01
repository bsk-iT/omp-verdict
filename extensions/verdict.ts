import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { projectRoots } from "./lib/project";
import { READONLY_TOOLS, observeSubagents } from "./lib/authorship";

const ENTRY_TYPE = "bsk.verdict";
const QUERY_CHANNEL = "verdict:query";
const HEALTH_CHANNEL = "verdict:health";
const MAESTRO_HEALTH_CHANNEL = "maestro:health";
const RECEIPT_DIR = path.join(".omp", "verdict");
const SESSIONS_DIR = "sessions";
const RECEIPT_FILE = "receipt.json";
const STATE_FILE = "current.json";
const VERIFIER_AGENT = "verifier";
const VERIFIER_ROLE = "@verifier";
const MAX_BLOCKS = 2;
const MUTATING_TOOLS: Record<string, true> = { edit: true, write: true, apply_patch: true };
/** Provider-side failures that keep work moving via a main-session review. */
const PROVIDER_FAILURE_RE =
  /usage[ _-]?limit|quota|rate[ _-]?limit|too many requests|\b429\b|unauthori[sz]ed|authentication|invalid api key|\b401\b|\b403\b|service unavailable|overloaded|\b50[23]\b|provider unavailable/i;

/** Generated or third-party directories: never where the author's own source lives. */
const WALK_IGNORES: Record<string, true> = {
  ".git": true,
  ".hg": true,
  ".svn": true,
  ".obsidian": true,
  "node_modules": true,
  "vendor": true,
  ".venv": true,
  "venv": true,
  "__pycache__": true,
  ".pytest_cache": true,
  ".mypy_cache": true,
  ".ruff_cache": true,
  "dist": true,
  "build": true,
  "out": true,
  "coverage": true,
  "target": true,
  ".next": true,
  ".nuxt": true,
  ".cache": true,
  ".turbo": true,
  ".gradle": true,
};

export type FileStamp = { mtime: number; size: number; ctime: number; name: string };
export type StampScan = Map<string, FileStamp>;

/** Approval kept after a verified stop until a project file changes; see the query handler. */
type RememberedApproval = {
  revision: string;
  root: string;
  changes: number;
  authors: string[];
  verifier: string | null;
  scan: StampScan;
  reviewer: "verifier" | "main";
  independent: boolean;
};

/** One approved path with the stamp it was approved at; `undefined` stamp = approved absence (deleted or scan-invisible). */
type ApprovedPath = { path: string; stamp: FileStamp | undefined };

/** Every path approved this session for one root, accumulated across verified stops. */
type AccumulatedApproval = { root: string; entries: Map<string, ApprovedPath> };

const RECEIPT_PREFIX = `${RECEIPT_DIR.replace(/\\/g, "/")}/`;

/**
 * The gate's state is per session, not per directory: two sessions sharing a working directory
 * would otherwise publish to the same file and clobber each other's revision.
 */
export function sessionDir(cwd: string, sessionId: string): string {
  return path.join(cwd, RECEIPT_DIR, SESSIONS_DIR, sessionId);
}

/** Forward-slash form of a session file, for prompts and block messages. */
const sessionLabel = (cwd: string, sessionId: string, file: string): string =>
  path.join(sessionDir(cwd, sessionId), file).replace(/\\/g, "/");

const defaultRoot = (cwd: string): string | null =>
  fs.existsSync(path.join(cwd, ".obsidian")) ? null : cwd;

/**
 * Every file under `root` outside an ignored directory, stamped from one `stat` per file:
 * the single scan every path (authorship, review comparison, base, remembered approval)
 * derives from. A directory is entered only when the dirent itself reports one, so a
 * symlink cycle cannot hang the walk.
 */
export function scanTree(root: string, ignoreRoots?: readonly string[]): StampScan {
  const ignored = new Set((ignoreRoots ?? []).map((entry) => pathKey(path.resolve(entry))));
  const files: StampScan = new Map();
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = String(entry.name);
      const relative = prefix ? `${prefix}/${name}` : name;
      if (entry.isDirectory()) {
        // A nested tracked root owns its subtree: the enclosing scan never enters it.
        if (!isWalkIgnored(name) && !ignored.has(pathKey(path.join(dir, name)))) walk(path.join(dir, name), relative);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(path.join(dir, name));
        files.set(pathKey(relative), { mtime: stat.mtimeMs, size: stat.size, ctime: stat.ctimeMs, name: relative });
      } catch {
        // Vanished between readdir and stat; the next scan reports it as deleted.
      }
    }
  };
  walk(root, "");
  return files;
}

/** Comparison key only; the display path keeps the case first observed. */
const pathKey = (file: string): string => (process.platform === "win32" ? file.toLowerCase() : file);

/** The single ignored-directory lookup: segment folded by `pathKey`, keys are lowercase. */
const isWalkIgnored = (part: string): boolean => WALK_IGNORES[pathKey(part)] === true;

/** Absolute-path equality; NTFS ignores case, so win32 compares the resolved form folded. */
const samePath = (left: string, right: string): boolean => {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};

/**
 * Stamp equality on mtime, size and ctime. Name is excluded: a snapshot entry may carry
 * the case supplied by the observed tool call while the scan reads the on-disk case.
 * A case-only rename still moves ctime on NTFS, so it remains a change.
 */
const sameStamp = (left: FileStamp, right: FileStamp): boolean =>
  left.mtime === right.mtime && left.size === right.size && left.ctime === right.ctime;

const TRANSIENT_DIRS: Record<string, true> = { "playwright-report": true };
/** Segments that mark generated output: churn only under one of these, never by extension alone. */
const ARTIFACT_DIRS: Record<string, true> = { logs: true, log: true, "test-results": true };
/** Source/config extensions: a file like this is project content wherever it lives. */
const SOURCE_LIKE_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|ya?ml|toml|py|rb|go|rs|java|kt|kts|cs|fs|php|sh|ps1|bash|zsh|css|scss|less|vue|svelte|sql)$/i;
/** Segments whose files are deliberate test inputs or expectations, never churn. */
const PRESERVED_DIRS: Record<string, true> = {
  fixtures: true,
  fixture: true,
  "__fixtures__": true,
  snapshots: true,
  "__snapshots__": true,
  testdata: true,
  "test-data": true,
};

/**
 * Transient test/log output the scan must not chase. Applied only to scan-discovered
 * diffs: an explicit tool write to the same path still enters the revision, and
 * fixture/snapshot segments are always preserved. No per-file git probing.
 */
export function isTransientArtifact(file: string): boolean {
  const parts = file.split(/[\\/]/).map((part) => pathKey(part));
  if (parts.some((part) => PRESERVED_DIRS[part] === true)) return false;
  if (parts.some((part) => TRANSIENT_DIRS[part] === true)) return true;
  const base = parts[parts.length - 1] ?? "";
  // Source/config code is project content wherever it lives (e.g. test-results/config.ts).
  if (SOURCE_LIKE_RE.test(base)) return false;
  if (/\.log\.\d+$/.test(base)) return true;
  // A bare `.log` name is not an artifact signal: only output directories mark churn,
  // so a pre-existing untracked log at the root is treated like any other file.
  return parts.some((part) => ARTIFACT_DIRS[part] === true);
}

/**
 * Whether any live file's full stamp differs; the gate's own artifacts never count.
 * `excludePaths` drops present or deleted files the caller proved git-ignored and
 * untracked (never in HEAD or the index); a kept path wins over both filters.
 */
export function stampChanged(
  before: StampScan,
  after: StampScan,
  keepPaths?: ReadonlySet<string>,
  excludePaths?: ReadonlySet<string>,
): boolean {
  // A path the cycle explicitly wrote or approved is never transient-filtered, even
  // when its name looks like churn (an explicit `.log` write counts, so its later
  // drift must drop the approval too).
  const ignored = (name: string): boolean =>
    pathKey(name).startsWith(RECEIPT_PREFIX) || (isTransientArtifact(name) && keepPaths?.has(pathKey(name)) !== true);
  for (const [key, stamp] of after) {
    if (ignored(stamp.name)) continue;
    if (keepPaths?.has(key) !== true && excludePaths?.has(key) === true) continue;
    const previous = before.get(key);
    if (!previous || !sameStamp(previous, stamp)) return true;
  }
  for (const [key, stamp] of before) {
    if (after.has(key) || ignored(stamp.name)) continue;
    if (keepPaths?.has(key) !== true && excludePaths?.has(key) === true) continue;
    return true;
  }
  return false;
}

/**
 * Paths whose stamp changed in any field since the snapshot. Observed tool writes refresh
 * their snapshot entry at write time, so any diff here is a later, unattributed change.
 */
export function escapedPaths(before: StampScan, after: StampScan): string[] {
  const changed = new Set<string>();
  for (const [key, stamp] of after) {
    const previous = before.get(key);
    if (!previous || !sameStamp(previous, stamp)) changed.add(stamp.name);
  }
  for (const [key, stamp] of before) {
    if (!after.has(key)) changed.add(stamp.name);
  }
  // Raw diff: transient filtering belongs to the scan call site, which knows which
  // paths this cycle explicitly wrote (those are never filtered).
  return [...changed].filter((file) => !pathKey(file).startsWith(RECEIPT_PREFIX)).sort();
}

/** A tool-supplied path as a forward-slash path relative to the session root. */
export function relativeTo(cwd: string, target: string): string {
  return path.relative(cwd, path.resolve(cwd, target)).replace(/\\/g, "/");
}

export type Armed = "off" | "on" | "once";

export type VerdictQueryResult =
  | "off"
  | "needs-project"
  | "clean"
  | "pending"
  | "verified"
  | "unverified"
  | "error";

/** Who fixed the root: the operator's arm folder, or a delegation/destination; absent in old payloads = "operator". */
export type PinnedBy = "operator" | "delegation" | null;

export type VerdictQueryResponse = {
  version: 1;
  sessionId: string;
  mode: Armed;
  root: string | null;
  revision: string | null;
  result: VerdictQueryResult;
  reason: string;
  changes: number;
  authors: string[];
  verifier: string | null;
  reviewer: "verifier" | "main" | null;
  independent: boolean;
  mainReview: boolean;
  /** Approved files for `root`, relative with `/`, deduplicated, deleted included; empty unless `verified`. */
  paths: string[];
  /**
   * Fully attributed slice of an `unverified` revision after an authentic independent
   * pass on exactly this revision (verifier receipt, valid checks, no fallback, no
   * family conflict, no drift or running jobs). Same relative/deduplicated form as
   * `paths`; absent unless `result` is `unverified` and that pass exists.
   */
  partialPaths?: string[];
  /**
   * `true` only when the observed receipt for exactly this revision is an authentic
   * `fail` — verifier write, or accepted main-session fallback — with named checks and
   * no drift since. Includes mixed/unattributed authorship: an authentic fail is never
   * read as an authorship gap. Absent without a review, after a pass, or on a
   * stale/spoofed receipt; absence of review is never a failure. Additive in version 1.
   */
  technicalFailure?: true;
  /** Whether the root was pinned (arm folder, `Project root:` line, destination, or restored pin); additive in version 1. */
  pinned: boolean;
  /** "operator" for `/verdict on|once <folder>`, "delegation" for a `Project root:` line or destination, else null. */
  pinnedBy: PinnedBy;
};

export type VerdictQueryPayload = {
  version: 1;
  sessionId: string;
  /** Absolute root to answer for (active or parked); omitted = the active root, as before. */
  root?: string;
  respond: (status: VerdictQueryResponse) => void;
};

export type VerdictHealthResponse = {
  version: 1;
  sessionId: string;
  mode: Armed;
  root: string | null;
  pinned: boolean;
  pinnedBy: PinnedBy;
  /** Active root first, then parked roots; in-memory only, never a disk scan. */
  roots: { root: string; state: "active" | "parked" }[];
};

export type VerdictHealthPayload = {
  version: 1;
  sessionId: string;
  respond: (health: VerdictHealthResponse) => void;
};

export type Mutation = { seq: number; tool: string; path: string };
type Contribution = Mutation & { model: string | null; fromScan?: boolean };

export type Receipt = {
  revision?: unknown;
  verdict?: unknown;
  checks?: unknown;
};

export type GateContext = {
  revision: string;
  lastMutationAt: number;
  lastVerifierAt: number;
  /** Modification time of the receipt file, or 0 when it does not exist. */
  receiptMtime: number;
  /** Session-scoped receipt path, for messages; falls back to the unsuffixed name. */
  receiptLabel?: string;
};

export type GateResult = { ok: boolean; code: string; detail: string };

export type ModelFacade = {
  current(): unknown;
  resolve(spec: string): unknown;
  family(model: unknown): string;
};

export type ModelFamilies = { author: string | null; verifier: string | null };

/** Tool arguments and session entries arrive as untrusted JSON, so every read narrows first. */
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Display label for a resolved model: the id string itself, or an `id`/`name`/`model` field. */
const modelLabelOf = (model: unknown): string | null => {
  if (typeof model === "string" && model) return model;
  const found = record(model);
  return text(found?.id) ?? text(found?.name) ?? text(found?.model) ?? null;
};

/** Resolve both lineages; the model may change mid-session, so this is read at every gate evaluation. */
export function modelFamilies(models: ModelFacade): ModelFamilies {
  try {
    const author = models.current();
    const verifier = models.resolve(VERIFIER_ROLE);
    return {
      author: author ? models.family(author) : null,
      verifier: verifier ? models.family(verifier) : null,
    };
  } catch {
    return { author: null, verifier: null };
  }
}

export function sameFamily(families: ModelFamilies): boolean {
  return Boolean(families.author && families.verifier && families.author === families.verifier);
}

export function applyFamilyVeto(gate: GateResult, families: ModelFamilies): GateResult {
  if (gate.ok && (!families.author || !families.verifier)) {
    return { ok: false, code: "unknown-family", detail: "cannot establish independent model families" };
  }
  if (gate.ok && sameFamily(families)) {
    return {
      ok: false,
      code: "same-family",
      detail: "the verifier belongs to the same model family as a contributor",
    };
  }
  return gate;
}

export function computeRevision(mutations: readonly Mutation[]): string {
  const body = mutations.map((m) => `${m.seq}\t${m.tool}\t${m.path}`).join("\n");
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

const DEVICE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
/** `C:\` and `C:/` are filesystem paths; every other `scheme:` is a device target. */
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;
const DEVICE_PREFIXES = [
  "xd:",
  "memory:",
  "artifact:",
  "skill:",
  "rule:",
  "agent:",
  "history:",
  "issue:",
  "pr:",
  "vault:",
  "mcp:",
  "omp:",
  "local:",
];

/**
 * Device targets (`xd://retain`, `memory://…`) are not files: no check can ever cover them,
 * so they must never enter the change set. Counting one made the gate demand verification of
 * something that does not exist on disk.
 */
export function isDeviceTarget(target: string): boolean {
  if (WINDOWS_DRIVE_RE.test(target)) return false;
  if (DEVICE_SCHEME_RE.test(target)) return true;
  const lower = target.toLowerCase();
  return DEVICE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function extractMutationPaths(tool: string, input: unknown): string[] {
  if (MUTATING_TOOLS[tool] !== true) return ["<unknown>"];
  const args = record(input);
  if (!args) return ["<unknown>"];
  const pathArg = text(args.path);

  const unquote = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "string") return parsed;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed;
  };
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined): void => {
    if (!raw) return;
    const target = unquote(raw);
    if (!target || seen.has(target) || isDeviceTarget(target)) return;
    seen.add(target);
    found.push(target);
  };

  if (tool === "edit" || tool === "apply_patch") {
    const lines = (text(args.input) ?? "").split(/\r?\n/);
    const magicPath = (raw: string): boolean =>
      /[\\/]/.test(raw) || /\.[A-Za-z0-9]{1,10}$/.test(raw.trim());
    // One payload speaks one format: the first structural line picks it, and body text of that
    // format (raw in sloppy mode) can never be mistaken for another format's header.
    let format: "sloppy" | "hashline" | "apply_patch" | "magic" | null = null;
    for (const line of lines) {
      if (/^@@\u200b?:(?:open|find|rep|repn|before|after)(?:\s|$)/.test(line)) {
        format = "sloppy";
        break;
      }
      if (/^\*\*\* (?:Add|Update|Delete) File:/.test(line) || /^\*\*\* Move to:/.test(line)) {
        format = "apply_patch";
        break;
      }
      if (/^\[[^\]#]+#[0-9A-Fa-f]{4}\]/.test(line)) {
        format = "hashline";
        break;
      }
      const magicHeader = line.match(/^#\s+(.+)$/);
      if (magicHeader && magicPath(magicHeader[1])) {
        format = "magic";
        break;
      }
    }
    let fenced = false;
    for (const line of lines) {
      if (line.trimStart().startsWith("```")) {
        fenced = !fenced;
        continue;
      }
      if (format === "hashline") {
        const section = line.match(/^\[([^\]#]+)#[0-9A-Fa-f]{4}\]/);
        if (section) {
          push(section[1]);
          continue;
        }
        // The move destination is a mutation target too; the section path alone misses it.
        const mv = line.match(/^MV\s+(.+)$/);
        if (mv) push(mv[1]);
        continue;
      }
      if (format === "sloppy") {
        const open = line.match(/^@@\u200b?:open\s+(.+)$/);
        if (open) push(open[1]);
        continue;
      }
      if (format === "apply_patch") {
        const header =
          line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/) ?? line.match(/^\*\*\* Move to:\s*(.+)$/);
        if (header) push(header[1]);
        continue;
      }
      if (format === "magic" && !fenced) {
        // Sections open with `# path`; only a path-looking remainder counts.
        const magic = line.match(/^#\s+(.+)$/);
        if (magic && magicPath(magic[1])) push(magic[1]);
      }
    }
  }

  if (Array.isArray(args.edits)) {
    const targets: string[] = [];
    const add = (raw: string | undefined): void => {
      if (!raw) return;
      const target = unquote(raw);
      if (target && !targets.includes(target) && !isDeviceTarget(target)) targets.push(target);
    };
    add(pathArg);
    for (const item of args.edits) add(text(record(item)?.rename));
    return targets;
  }
  if (found.length) return found;
  if (!pathArg) return ["<unknown>"];
  return isDeviceTarget(pathArg) ? [] : [pathArg];
}

export function isReceiptPath(target: string): boolean {
  const normalized = target.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.omp/verdict/") || normalized.startsWith(".omp/verdict/");
}

/** How many verifier items a `task` call carries; a revision gets exactly one. */
export function verifierSpawnCount(input: unknown): number {
  const args = record(input);
  if (!args) return 0;
  const items = Array.isArray(args.tasks) ? args.tasks : [args];
  return items.filter((item) => text(record(item)?.agent) === VERIFIER_AGENT).length;
}

export function mentionsVerifier(input: unknown): boolean {
  const args = record(input);
  if (!args) return false;
  if (text(args.agent) === VERIFIER_AGENT) return true;
  return list(args.tasks).some((item) => text(record(item)?.agent) === VERIFIER_AGENT);
}

export function checkReceipt(receipt: Receipt | null, gate: GateContext): GateResult {
  const label = gate.receiptLabel ?? `${RECEIPT_DIR}/${RECEIPT_FILE}`;
  if (!receipt) {
    return { ok: false, code: "missing-receipt", detail: `${label} not found` };
  }
  if (receipt.revision !== gate.revision) {
    return {
      ok: false,
      code: "stale-receipt",
      detail: `receipt covers revision ${String(receipt.revision ?? "<none>")}, current revision is ${gate.revision}`,
    };
  }
  if (receipt.verdict !== "pass") {
    return { ok: false, code: "verdict-not-pass", detail: `verdict is "${String(receipt.verdict ?? "<none>")}"` };
  }
  // A pass that names no command is the false confidence this gate exists to prevent.
  // The check is enforced here rather than left to the verifier's instructions.
  const checks = list(receipt.checks);
  if (checks.length === 0 || checks.some((check) => typeof check !== "string" || check.trim() === "")) {
    return {
      ok: false,
      code: "no-checks",
      detail: `${label} claims a pass without naming a check it ran`,
    };
  }
  // Inclusive: both stamps are wall-clock milliseconds, and the revision hash is the real
  // binding. A strict `>` false-blocks whenever the two land in the same millisecond.
  if (gate.lastVerifierAt < gate.lastMutationAt) {
    return { ok: false, code: "verifier-before-change", detail: "no verifier run after the last change" };
  }
  // The file's own mtime, not a model-written field: the datum comes from the filesystem.
  if (gate.receiptMtime < gate.lastMutationAt) {
    return {
      ok: false,
      code: "receipt-predates-change",
      detail: `${label} was last written before the current change`,
    };
  }
  return { ok: true, code: "verified", detail: gate.revision };
}

export default function verdictExtension(pi: ExtensionAPI): void {
  let armed: Armed = "off";
  let mutations: Contribution[] = [];
  let verifierModel: string | null = null;
  let observedReceipt: { raw: string; model: string | null; at: number } | null = null;
  let launchDir = "";
  const mainCalls = new Map<string, string | null>();
  /** Effective models that emitted a disk-capable tool call this cycle (verifier excluded). */
  const candidateModels = new Set<string>();
  let candidateUnknown = false;
  /** Verifier's disk-capable window: opened at its first capable call, closed by a scan at its terminal lifecycle. */
  let verifierWindow: { start: number; end: number | null } | null = null;
  let seq = 0;
  let lastMutationAt = 0;
  let lastVerifierAt = 0;
  let blocks = 0;
  let blocksRevision = "";
  let outcome = "none";
  let ownerSession: string | null = null;
  let treeSnapshot: StampScan | null = null;
  /** Photograph taken when the verifier was spawned; stored in the remembered approval. */
  let reviewedStamps: StampScan | null = null;
  /** Parent `task` call of the most recent verifier spawn: the only receipt that counts. */
  let latestVerifierParent: string | null = null;
  /** Latest verifier spawn ended by a provider failure: main may review this revision. */
  let fallbackReview: { parent: string; revision: string } | null = null;
  let receiptReviewer: "verifier" | "main" | null = null;
  let fallbackIndependent = false;
  let acceptedFallbackRevision: string | null = null;
  /** Revision with an authentic observed `fail`: a veto kept across re-review spawns until a pass replaces it. */
  let failureRevision: string | null = null;
  /** Revision that already received its one normal review attempt (verifier spawn). */
  let reviewAttemptedRevision: string | null = null;
  /** Revision whose one review was already requested at turn end (same-revision re-ask guard). */
  let reviewRequestedRevision: string | null = null;

  /** Whether the single normal review was already attempted or requested for the current revision. */
  const reviewAttempted = (): boolean =>
    observedReceipt !== null ||
    reviewAttemptedRevision !== null ||
    acceptedFallbackRevision !== null ||
    (ownerSession !== null && reviewRequestedRevision !== null && reviewRequestedRevision === revisionFor(ownerSession));
  /** Call-start sequence per pending mutating call, for provisional replacement rules. */
  const onsetByCall = new Map<string, number>();
  let root: string | null = null;
  let pinned = false;
  let pinnedBy: PinnedBy = null;
  /** Complete cycles of roots set aside by a switch, keyed by `pathKey(root)`; only `root` is live. */
  const parkedRoots = new Map<string, RootCycle>();
  /** Parent `task` calls tracked for subagent observation; a switch is refused while any is running. */
  const trackedTaskParents = new Set<string>();
  const runningSubagents = new Set<string>();
  let rememberedApproval: RememberedApproval | null = null;
  let accumulatedApproval: AccumulatedApproval | null = null;
  let subInstance = false;
  let liveModels: ModelFacade | null = null;
  let liveCwd = "";
  let liveRunningJobs: () => unknown[] = () => [];

  const revisionFor = (sessionId: string): string =>
    computeRevision([
      { seq: 0, tool: sessionId, path: root ?? "" },
      ...mutations.map(({ seq, tool, path, model }) => ({ seq, tool: JSON.stringify([tool, model]), path })),
    ]);

  const distinctAuthors = (list: readonly Contribution[]): string[] =>
    [...new Set(list.map((mutation) => mutation.model ?? "unknown"))];

  /**
   * Accumulated approved paths as of `photograph`, overlaid with the paths approved now.
   * A prior entry survives only while its stamp still matches the photograph (absence
   * must stay absent); a current path always replaces its prior stamp or absence.
   */
  const mergedApprovalPaths = (
    prior: AccumulatedApproval | null,
    current: readonly string[],
    photograph: StampScan | null,
    forRoot: string | null,
  ): Map<string, ApprovedPath> => {
    const merged = new Map<string, ApprovedPath>();
    const currentKeys = new Set(current.map((file) => pathKey(file)));
    if (prior && forRoot && samePath(prior.root, forRoot)) {
      for (const [key, entry] of prior.entries) {
        const live = photograph?.get(key);
        const stale =
          photograph !== null &&
          !currentKeys.has(key) &&
          !(entry.stamp ? live && sameStamp(entry.stamp, live) : !live);
        if (!stale) merged.set(key, live ? { path: live.name, stamp: entry.stamp } : entry);
      }
    }
    for (const file of current) {
      const key = pathKey(file);
      const live = photograph?.get(key);
      merged.set(key, { path: live?.name ?? merged.get(key)?.path ?? file, stamp: live });
    }
    return merged;
  };

  const recordCandidate = (model: string | null): void => {
    if (model) candidateModels.add(model);
    else candidateUnknown = true;
  };

  /**
   * Whether a mutating call ever touched project disk: a device-only target (`agent://`,
   * `local://`, …) or a write to the session receipt alone does not make its issuer a
   * candidate author. "<unknown>" (no readable target) still counts.
   */
  const countsAsCapable = (tool: string, input: unknown): boolean => {
    if (MUTATING_TOOLS[tool] !== true) return true;
    const targets = extractMutationPaths(tool, input);
    return targets.length > 0 && !targets.every(isReceiptPath);
  };

  // The bus handler receives no ctx, so the last handler ctx is kept for models and job snapshot.
  // Only the owning session's ctx may replace it: a foreign ctx with an empty snapshot would
  // mask this session's running work and seed state it does not own.
  const captureLive = (ctx: {
    cwd: string;
    models: ModelFacade;
    sessionManager: { getSessionId(): string };
    getAsyncJobSnapshot?: () => { running?: unknown } | null;
  }): void => {
    if (ownerSession && ctx.sessionManager.getSessionId() !== ownerSession) return;
    liveModels = ctx.models;
    liveCwd = ctx.cwd;
    liveRunningJobs = () => ((ctx.getAsyncJobSnapshot?.()?.running ?? []) as unknown[]);
  };

  /**
   * Void the remembered approval of every target's owner root (active or parked),
   * so a disarmed write the scan may never see (e.g. under `dist`) still drops the
   * approval of the root that owns the file. Returns whether any approval fell.
   */
  const dropsRemembered = (tool: string, input: unknown): boolean => {
    let dropped = false;
    for (const target of extractMutationPaths(tool, input)) {
      if (target === "<unknown>" || isReceiptPath(target)) continue;
      const abs = path.resolve(launchDir, target);
      const owner = ownerRootFor(abs);
      if (!owner) continue;
      // `.git` is ignored by the scan, so a tool write there must not count either.
      const key = pathKey(relativeTo(owner, abs));
      if (key === ".git" || key.startsWith(".git/")) continue;
      if (rememberedApproval && samePath(rememberedApproval.root, owner)) {
        rememberedApproval = null;
        dropped = true;
        continue;
      }
      for (const parked of parkedRoots.values()) {
        if (parked.root && samePath(parked.root, owner) && parked.rememberedApproval) {
          parked.rememberedApproval = null;
          dropped = true;
        }
      }
    }
    return dropped;
  };

  /** Approved path keys for `forRoot`, so explicitly approved files are never transient-filtered. */
  const approvedKeepPaths = (forRoot: string): ReadonlySet<string> | undefined =>
    accumulatedApproval && samePath(accumulatedApproval.root, forRoot)
      ? new Set(accumulatedApproval.entries.keys())
      : undefined;

  /**
   * One batched index lookup: which transient-looking candidates does git track?
   * A tracked log is project content, never churn. Fixed arguments, no shell, and
   * only called when candidates exist; any failure returns null and callers treat
   * every candidate as tracked (conservative: never filter on doubt).
   */
  const trackedBatch = (rootDir: string, candidates: string[]): Set<string> | null => {
    // No enclosing repository: nothing is tracked, so churn filtering applies as-is.
    if (!climbProjectRoot(rootDir)) return new Set();
    try {
      const specs = candidates.map((candidate) => `:(literal)${candidate}`);
      const run = spawnSync("git", ["-C", rootDir, "ls-files", "-z", "--", ...specs], {
        encoding: "utf8",
        shell: false,
        timeout: 10_000,
      });
      if (run.error || run.status !== 0) return null;
      return new Set(run.stdout.split("\0").filter(Boolean).map((p) => pathKey(p.replace(/\\/g, "/"))));
    } catch {
      return null;
    }
  };

  /**
   * One batched ignore lookup for many candidates via stdin (never per file):
   * `git check-ignore` is index-aware, so tracked and staged files are never
   * reported ignored, and nested rules plus `!` exceptions come from git itself.
   * Exit 1 means "none ignored", not failure; any other failure returns null and
   * callers filter nothing. No enclosing repository returns an empty set.
   */
  const ignoredBatch = (rootDir: string, candidates: string[]): Set<string> | null => {
    if (!candidates.length) return new Set();
    if (!climbProjectRoot(rootDir)) return new Set();
    try {
      const run = spawnSync("git", ["-C", rootDir, "check-ignore", "-z", "--stdin"], {
        encoding: "utf8",
        shell: false,
        timeout: 10_000,
        input: `${candidates.join("\0")}\0`,
      });
      if (run.error || (run.status !== 0 && run.status !== 1)) return null;
      return new Set(run.stdout.split("\0").filter(Boolean).map((p) => pathKey(p.replace(/\\/g, "/"))));
    } catch {
      return null;
    }
  };

  /**
   * Paths in HEAD under `rootDir` (cwd-relative subtree), or null when membership
   * cannot be proven. The empty set is reserved for an unborn branch — symbolic
   * HEAD whose ref does not exist yet (`show-ref --verify -q` exits 1) — because
   * `ls-tree` exits 128 there and on every real failure (bad ref/object, corrupt
   * repo) alike. A detached HEAD (symbolic-ref exits 1) goes straight to the
   * listing, and any failure there is also null.
   */
  const headPaths = (rootDir: string): Set<string> | null => {
    const run = (args: string[]) =>
      spawnSync("git", ["-C", rootDir, ...args], { encoding: "utf8", shell: false, timeout: 10_000 });
    try {
      const sym = run(["symbolic-ref", "-q", "HEAD"]);
      if (sym.error || (sym.status !== 0 && sym.status !== 1)) return null;
      if (sym.status === 0) {
        const branch = sym.stdout.trim();
        if (!branch) return null;
        const show = run(["show-ref", "--verify", "-q", branch]);
        if (show.error) return null;
        if (show.status === 1) return new Set();
        if (show.status !== 0) return null;
      }
      const tree = run(["ls-tree", "-r", "-z", "--name-only", "HEAD"]);
      if (tree.error || tree.status !== 0) return null;
      return new Set(tree.stdout.split("\0").filter(Boolean).map((p) => pathKey(p.replace(/\\/g, "/"))));
    } catch {
      return null;
    }
  };

  /** Paths in the index under `rootDir` (cwd-relative subtree), one listing; failure → null. */
  const indexPaths = (rootDir: string): Set<string> | null => {
    try {
      const run = spawnSync("git", ["-C", rootDir, "ls-files", "-z", "--cached"], {
        encoding: "utf8",
        shell: false,
        timeout: 10_000,
      });
      if (run.error || run.status !== 0) return null;
      return new Set(run.stdout.split("\0").filter(Boolean).map((p) => pathKey(p.replace(/\\/g, "/"))));
    } catch {
      return null;
    }
  };

  /**
   * Git-ignored, untracked candidates whose stamp changed, present or deleted.
   * Either kind additionally must be absent from HEAD and the index: `git rm`
   * and `git rm --cached` de-index a tracked file so check-ignore reports it
   * again, while a staged-forced file is protected by the index even before any
   * commit (a repo with no HEAD yet simply has no HEAD members). Any git
   * failure while proving membership filters nothing.
   */
  const ignoredChangedPaths = (
    rootDir: string,
    before: StampScan,
    after: StampScan,
    keep: ReadonlySet<string>,
  ): Set<string> => {
    const present: string[] = [];
    const deleted: string[] = [];
    for (const [key, stamp] of after) {
      const prev = before.get(key);
      if ((!prev || !sameStamp(prev, stamp)) && !keep.has(key)) present.push(stamp.name);
    }
    for (const [key, stamp] of before) {
      if (!after.has(key) && !keep.has(key)) deleted.push(stamp.name);
    }
    const candidates = [...present, ...deleted];
    if (!candidates.length) return new Set();
    const ignored = ignoredBatch(rootDir, candidates);
    if (ignored === null) return new Set();
    const hits = [...present, ...deleted].filter((name) => ignored.has(pathKey(name)));
    if (!hits.length) return new Set();
    const index = indexPaths(rootDir);
    if (index === null) return new Set();
    const head = headPaths(rootDir);
    if (head === null) return new Set();
    const result = new Set<string>();
    for (const name of hits) {
      const key = pathKey(name);
      if (!head.has(key) && !index.has(key)) result.add(key);
    }
    return result;
  };

  /** Stamp filters: approved paths plus tracked transient drift kept; git-ignored churn excluded. */
  const stampFilters = (
    rootDir: string,
    before: StampScan,
    after: StampScan,
  ): { keep: ReadonlySet<string>; exclude: ReadonlySet<string> } => {
    const keep = new Set(approvedKeepPaths(rootDir) ?? []);
    const candidates: string[] = [];
    for (const [key, stamp] of after) {
      const prev = before.get(key);
      if ((!prev || !sameStamp(prev, stamp)) && isTransientArtifact(stamp.name) && !keep.has(key)) candidates.push(stamp.name);
    }
    for (const [key, stamp] of before) {
      if (!after.has(key) && isTransientArtifact(stamp.name) && !keep.has(key)) candidates.push(stamp.name);
    }
    if (candidates.length) {
      const tracked = trackedBatch(rootDir, candidates);
      for (const candidate of candidates) if (tracked === null || tracked.has(pathKey(candidate))) keep.add(pathKey(candidate));
    }
    return { keep, exclude: ignoredChangedPaths(rootDir, before, after, keep) };
  };

  /** Every tracked root spelling (active first as stored, then parked), resolved once per call. */
  const trackedRootList = (): string[] => {
    const roots = new Set<string>();
    if (root) roots.add(path.resolve(root));
    for (const parked of parkedRoots.values()) if (parked.root) roots.add(path.resolve(parked.root));
    return [...roots];
  };

  /** The innermost tracked root containing `abs` — the unique owner of that file — or null. */
  const ownerRootFor = (abs: string, roots: readonly string[] = trackedRootList()): string | null => {
    let owner: string | null = null;
    for (const candidate of roots) {
      if (insideDir(candidate, abs) && (!owner || candidate.length > owner.length)) owner = candidate;
    }
    return owner;
  };

  /**
   * Scan of one tracked root with every existing tracked descendant subtree excluded.
   * A descendant whose folder is gone is not excluded: its deletions belong to the
   * enclosing scan again, and its own cycle reports missing (see parkedPendingRoots).
   */
  /**
   * The enclosing tracked root a declaration/destination resolves to, or null when
   * the folder stands alone. A clean default root (never declared, nothing recorded)
   * is abandonable: an inner declaration/destination narrows past it instead of
   * resolving to it, and the switch discards it rather than parking it.
   */
  /**
   * Park the active capture in the map for a swap sweep and return the restore:
   * an entry that already existed (e.g. just parked by `fixRoot`) is put back,
   * only an entry this sweep added is removed — never another cycle's pendency.
   */
  const parkActiveForSwap = (active: RootCycle): (() => void) => {
    const key = active.root ? pathKey(active.root) : null;
    const previous = key ? parkedRoots.get(key) : undefined;
    if (key) parkedRoots.set(key, active);
    return () => {
      if (!key) return;
      if (previous) parkedRoots.set(key, previous);
      else parkedRoots.delete(key);
    };
  };

  /** Swap a parked cycle in, collect its disk, store it back, and restore the active cycle. */
  const collectParkedCycle = (key: string, cwd: string, sessionId: string): RootCycle | undefined => {
    const parked = parkedRoots.get(key);
    if (!parked) return undefined;
    const active = captureCycle();
    const restoreActive = parkActiveForSwap(active);
    try {
      applyCycle(parked);
      collect(cwd, sessionId);
      const updated = captureCycle();
      parkedRoots.set(key, updated);
      return updated;
    } finally {
      restoreActive();
      applyCycle(active);
      writeState(cwd, sessionId);
    }
  };

  const enclosingForResolution = (dir: string, cwd: string, sessionId: string): string | null => {
    const owner = ownerRootFor(dir);
    if (!owner || samePath(owner, dir)) return owner;
    if (root && samePath(owner, root)) {
      // "Clean" is a disk question, not a memory one: sweep the active default
      // root first so a shell change since the base counts as recorded alteration.
      if (pinnedBy === null) collect(cwd, sessionId);
      return pinnedBy === null && mutations.length === 0 && !rememberedApproval && !accumulatedApproval ? null : owner;
    }
    for (const [key, cycle] of parkedRoots.entries()) {
      if (cycle.root && samePath(cycle.root, owner)) {
        if (cycle.pinnedBy !== null) return owner;
        const updated = collectParkedCycle(key, cwd, sessionId);
        return updated &&
          updated.mutations.length === 0 &&
          !updated.rememberedApproval &&
          !updated.accumulatedApproval
          ? null
          : owner;
      }
    }
    return owner;
  };

  const scanOwned = (forRoot: string): StampScan =>
    scanTree(
      forRoot,
      trackedRootList().filter(
        (candidate) =>
          !samePath(candidate, forRoot) &&
          insideDir(forRoot, candidate) &&
          fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true,
      ),
    );

  /** The remembered approval, dropped as soon as any project file differs from its scan. */
  const rememberedIfValid = (): RememberedApproval | null => {
    if (!rememberedApproval) return null;
    if (root && !samePath(root, rememberedApproval.root)) {
      rememberedApproval = null;
      accumulatedApproval = null;
      return null;
    }
    const live = scanOwned(rememberedApproval.root);
    const filters = stampFilters(rememberedApproval.root, rememberedApproval.scan, live);
    if (stampChanged(rememberedApproval.scan, live, filters.keep, filters.exclude)) {
      rememberedApproval = null;
      return null;
    }
    return rememberedApproval;
  };

  // The block budget belongs to one revision; a new revision must not inherit an exhausted budget.
  const refreshBlockBudget = (sessionId: string): void => {
    const revision = revisionFor(sessionId);
    if (revision !== blocksRevision) {
      blocks = 0;
      blocksRevision = revision;
    }
  };

  const clearObservedReceipt = (): void => {
    verifierModel = null;
    lastVerifierAt = 0;
    observedReceipt = null;
    reviewedStamps = null;
    receiptReviewer = null;
    fallbackReview = null;
    fallbackIndependent = false;
    acceptedFallbackRevision = null;
  };

  const binding = (cwd: string, sessionId: string): string =>
    `Verdict owner: ${sessionId}. Project root: ${root}. Read only this state: ${sessionLabel(cwd, sessionId, STATE_FILE)}. Write the receipt to ${sessionLabel(cwd, sessionId, RECEIPT_FILE)}.`;

  /** Every new base with a known root and active mode is born from a scan, never null. */
  const primeBase = (): void => {
    treeSnapshot =
      armed !== "off" && root && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() ? scanOwned(root) : null;
  };

  const baseline = (opts?: { keepObservers?: boolean; keepInFlight?: boolean }): void => {
    mutations = [];
    verifierModel = null;
    observedReceipt = null;
    // The call that fixes a fresh root already registered its author/candidacy at
    // message_end; clearing them here would orphan that first mutation.
    if (!opts?.keepInFlight) {
      mainCalls.clear();
      candidateModels.clear();
      candidateUnknown = false;
    } else {
      // Fresh cycle, but the fixing call is already in flight: its model stays a
      // candidate lead, while the parked cycle's candidates do not leak across roots.
      candidateModels.clear();
      candidateUnknown = false;
      for (const model of mainCalls.values()) {
        if (model) candidateModels.add(model);
        else candidateUnknown = true;
      }
    }
    verifierWindow = null;
    // A root switch keeps observers: a late subagent event must still land in its parked root.
    if (!opts?.keepObservers) {
      observers.clear();
      trackedTaskParents.clear();
      runningSubagents.clear();
    }
    seq = 0;
    lastMutationAt = 0;
    lastVerifierAt = 0;
    blocks = 0;
    blocksRevision = "";
    treeSnapshot = null;
    onsetByCall.clear();
    reviewedStamps = null;
    latestVerifierParent = null;
    receiptReviewer = null;
    fallbackReview = null;
    fallbackIndependent = false;
    acceptedFallbackRevision = null;
    failureRevision = null;
    reviewAttemptedRevision = null;
    reviewRequestedRevision = null;
    rememberedApproval = null;
    accumulatedApproval = null;
  };

  const applyMode = (mode: Armed, clearParked = true): void => {
    armed = mode;
    baseline();
    // Operator off/rearm forgets parked roots; the internal once-disarm after a verified
    // stop keeps them so per-root queries keep answering (see the verified-stop path).
    if (clearParked) parkedRoots.clear();
    outcome = mode === "off" ? "none" : "armed";
    pi.appendEntry(ENTRY_TYPE, { mode, root, pinned, pinnedBy });
  };

  /** One root's complete live cycle, parked/restored whole by a switch; never mixed across roots. */
  type RootCycle = {
    root: string | null;
    pinned: boolean;
    pinnedBy: PinnedBy;
    mutations: Contribution[];
    verifierModel: string | null;
    observedReceipt: { raw: string; model: string | null; at: number } | null;
    mainCalls: Map<string, string | null>;
    candidateModels: string[];
    candidateUnknown: boolean;
    verifierWindow: { start: number; end: number | null } | null;
    seq: number;
    lastMutationAt: number;
    lastVerifierAt: number;
    blocks: number;
    blocksRevision: string;
    outcome: string;
    treeSnapshot: StampScan | null;
    reviewedStamps: StampScan | null;
    latestVerifierParent: string | null;
    fallbackReview: { parent: string; revision: string } | null;
    receiptReviewer: "verifier" | "main" | null;
    fallbackIndependent: boolean;
    acceptedFallbackRevision: string | null;
    failureRevision: string | null;
    reviewAttemptedRevision: string | null;
    reviewRequestedRevision: string | null;
    onsetByCall: Map<string, number>;
    rememberedApproval: RememberedApproval | null;
    accumulatedApproval: AccumulatedApproval | null;
  };

  /** Snapshot the live cycle (sets/maps baseline would clear are copied, others shallow-copied). */
  const captureCycle = (): RootCycle => ({
    root,
    pinned,
    pinnedBy,
    mutations: mutations.map((mutation) => ({ ...mutation })),
    verifierModel,
    observedReceipt: observedReceipt ? { ...observedReceipt } : null,
    mainCalls: new Map(mainCalls),
    candidateModels: [...candidateModels],
    candidateUnknown,
    verifierWindow: verifierWindow ? { ...verifierWindow } : null,
    seq,
    lastMutationAt,
    lastVerifierAt,
    blocks,
    blocksRevision,
    outcome,
    treeSnapshot: treeSnapshot ? new Map(treeSnapshot) : null,
    reviewedStamps: reviewedStamps ? new Map(reviewedStamps) : null,
    latestVerifierParent,
    fallbackReview: fallbackReview ? { ...fallbackReview } : null,
    receiptReviewer,
    fallbackIndependent,
    acceptedFallbackRevision,
    failureRevision,
    reviewAttemptedRevision,
    reviewRequestedRevision,
    onsetByCall: new Map(onsetByCall),
    rememberedApproval: rememberedApproval
      ? { ...rememberedApproval, authors: [...rememberedApproval.authors], scan: new Map(rememberedApproval.scan) }
      : null,
    accumulatedApproval: accumulatedApproval
      ? {
          root: accumulatedApproval.root,
          entries: new Map([...accumulatedApproval.entries].map(([key, entry]) => [key, { ...entry }])),
        }
      : null,
  });

  const applyCycle = (cycle: RootCycle): void => {
    root = cycle.root;
    pinned = cycle.pinned;
    pinnedBy = cycle.pinnedBy;
    mutations = cycle.mutations;
    verifierModel = cycle.verifierModel;
    observedReceipt = cycle.observedReceipt;
    mainCalls.clear();
    for (const [key, value] of cycle.mainCalls) mainCalls.set(key, value);
    candidateModels.clear();
    for (const model of cycle.candidateModels) candidateModels.add(model);
    candidateUnknown = cycle.candidateUnknown;
    verifierWindow = cycle.verifierWindow;
    seq = cycle.seq;
    lastMutationAt = cycle.lastMutationAt;
    lastVerifierAt = cycle.lastVerifierAt;
    blocks = cycle.blocks;
    blocksRevision = cycle.blocksRevision;
    outcome = cycle.outcome;
    treeSnapshot = cycle.treeSnapshot;
    reviewedStamps = cycle.reviewedStamps;
    latestVerifierParent = cycle.latestVerifierParent;
    fallbackReview = cycle.fallbackReview;
    receiptReviewer = cycle.receiptReviewer;
    fallbackIndependent = cycle.fallbackIndependent;
    acceptedFallbackRevision = cycle.acceptedFallbackRevision;
    failureRevision = cycle.failureRevision;
    reviewAttemptedRevision = cycle.reviewAttemptedRevision;
    reviewRequestedRevision = cycle.reviewRequestedRevision;
    onsetByCall.clear();
    for (const [key, value] of cycle.onsetByCall) onsetByCall.set(key, value);
    rememberedApproval = cycle.rememberedApproval;
    accumulatedApproval = cycle.accumulatedApproval;
  };

  // The revision the verifier must copy lives in the filesystem, never in a prompt:
  // a placeholder injected into the protocol is exactly what a model copies back verbatim.
  const writeState = (cwd: string, sessionId: string): boolean => {
    if (!sessionId) return false;
    try {
      const dir = sessionDir(cwd, sessionId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, STATE_FILE),
        `${JSON.stringify(
          {
            session: sessionId,
            root,
            revision: revisionFor(sessionId),
            changes: mutations.length,
            authors: mutations.map(({ path, model }) => ({ path, model })),
            // The verifier cannot inspect a change it cannot locate, and the revision hash is
            // one-way. Without the paths it has to guess from git state.
            paths: [...new Set(mutations.map((mutation) => mutation.path))],
            // Leads only, never authors: models that emitted a disk-capable call this cycle.
            // An unattributed change stays unattributed however many candidates surround it.
            candidates: candidateUnknown ? [] : [...candidateModels],
            candidateUnknown,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      return true;
    } catch (error) {
      pi.logger.warn("[verdict] state write failed", error);
      return false;
    }
  };

  /** Observed-write handling against whichever cycle is currently applied (active or swapped-in). */
  const observeWriteInCycle = (
    tool: string,
    input: unknown,
    model: string | null,
    verifier: boolean,
    parentCallId: string | null,
    callId: string | null,
  ): void => {
    const onsetSeq = callId ? onsetByCall.get(callId) : undefined;
    if (callId) onsetByCall.delete(callId);
    if (!root || !ownerSession) return;
    const targets = extractMutationPaths(tool, input);
    const receiptTarget = path.join(sessionDir(launchDir, ownerSession), RECEIPT_FILE);
    // A receipt from a superseded verifier spawn is ignored whole: it neither replaces
    // the current spawn's receipt nor erases it, in either arrival order.
    if (verifier && targets.some(isReceiptPath) && parentCallId !== latestVerifierParent) return;
    // Principal writing the receipt itself, only inside the fallback state for this
    // revision (parentCallId null: principal tool_result, never a subagent bus write).
    if (
      !verifier &&
      model !== null &&
      parentCallId === null &&
      fallbackReview &&
      acceptedFallbackRevision === revisionFor(ownerSession) &&
      tool === "write" &&
      targets.length === 1 &&
      samePath(receiptTarget, path.resolve(launchDir, targets[0]))
    ) {
      verifierModel = model;
      receiptReviewer = "main";
      const raw = text(record(input)?.content);
      observedReceipt = raw === undefined ? null : { raw, model, at: Date.now() };
      noteObservedReceipt();
      return;
    }
    if (verifier && tool === "write" && lastVerifierAt && targets.length === 1 &&
        samePath(receiptTarget, path.resolve(launchDir, targets[0]))) {
      verifierModel = model;
      receiptReviewer = "verifier";
      // Approval binds to the content declared on this write; a later rewrite of the file cannot replace it.
      // Without declared content there is nothing bound to approve, so the disk is never read as a fallback.
      const raw = text(record(input)?.content);
      observedReceipt = raw === undefined ? null : { raw, model, at: Date.now() };
      noteObservedReceipt();
      return;
    }
    // Any other observed write to a receipt path forges or replaces the artifact; void the observed one.
    if (targets.some(isReceiptPath)) clearObservedReceipt();
    const project = root;
    const touched = targets
      .filter((target) => target !== "<unknown>" && !isReceiptPath(target))
      .map((target) => path.resolve(launchDir, target))
      // Only files this cycle owns (innermost tracked root) enter it; the wrapper
      // routes every other owner's files to that owner's cycle.
      .filter((abs) => {
        const owner = ownerRootFor(abs);
        return !owner || samePath(owner, project);
      })
      .map((abs) => relativeTo(project, abs))
      // `.git` is ignored by the scan: a tool write there is not a project change.
      .filter((file) => file !== ".." && !file.startsWith("../") && !path.isAbsolute(file) && pathKey(file) !== ".git" && !pathKey(file).startsWith(".git/"));
    if (!touched.length) return;
    seq += 1;
    for (const file of touched) {
      // A scan may have recorded this very write first (event queued behind the scan): replace
      // that provisional only when it was created after this call started. A provisional from
      // before the call is an earlier unattributed change and stays, confirmed or not.
      const scanMatches: number[] = [];
      for (let index = mutations.length - 1; index >= 0; index -= 1) {
        const entry = mutations[index];
        if (entry.fromScan === true && entry.seq > (onsetSeq ?? -1) && pathKey(entry.path) === pathKey(file) && entry.model === null) {
          scanMatches.push(index);
        }
      }
      if (scanMatches.length) {
        if (model !== null) {
          // One real author replaces every provisional copy, including the extra
          // contributions an agent answer recorded for the other candidates.
          const keep = scanMatches[scanMatches.length - 1];
          const entry = mutations[keep];
          entry.model = model;
          entry.tool = tool;
          entry.fromScan = false;
          for (const index of scanMatches) {
            if (index !== keep) mutations.splice(index, 1);
          }
        }
      } else {
        mutations.push({ seq, tool, path: file, model });
      }
      refreshSnapshot(file);
    }
    clearObservedReceipt();
    lastMutationAt = Date.now();
    refreshBlockBudget(ownerSession);
    writeState(launchDir, ownerSession);
  };

  /**
   * Route an observed write to its owner cycle(s): the innermost tracked root holding
   * each file, active or parked, through the exact same in-cycle handling — so a late
   * write for a parked root preserves a pre-call unattributed record just like the
   * active root does. A verifier receipt goes to the cycle whose spawn it answers.
   */
  const observeWrite = (
    tool: string,
    input: unknown,
    model: string | null,
    verifier: boolean,
    parentCallId: string | null,
    callId: string | null,
  ): void => {
    if (armed === "off") {
      // Disarmed observation exists only to void a remembered approval on a write the
      // tree scan may never see (ignored directories such as dist).
      dropsRemembered(tool, input);
      return;
    }
    if (!root || !ownerSession) return;
    const targets = extractMutationPaths(tool, input);
    const parkedKeyFor = (owner: string): string | null => {
      for (const [key, cycle] of parkedRoots) if (cycle.root && samePath(cycle.root, owner)) return key;
      return null;
    };
    if (verifier && parentCallId && parentCallId !== latestVerifierParent && targets.some(isReceiptPath)) {
      for (const [key, cycle] of parkedRoots) {
        if (cycle.latestVerifierParent !== parentCallId) continue;
        const active = captureCycle();
        const restoreActive = parkActiveForSwap(active);
        try {
          applyCycle(cycle);
          observeWriteInCycle(tool, input, model, verifier, parentCallId, callId);
          parkedRoots.set(key, captureCycle());
        } finally {
          restoreActive();
          applyCycle(active);
          writeState(launchDir, ownerSession);
        }
        return;
      }
    }
    const parkedKeys = new Set<string>();
    let hasActiveBucket = targets.length === 0 || targets.some(isReceiptPath);
    for (const target of targets) {
      if (target === "<unknown>") {
        hasActiveBucket = true;
        continue;
      }
      if (isReceiptPath(target)) continue;
      const owner = ownerRootFor(path.resolve(launchDir, target));
      if (!owner || samePath(owner, root)) {
        hasActiveBucket = true;
        continue;
      }
      const key = parkedKeyFor(owner);
      if (key) parkedKeys.add(key);
      else hasActiveBucket = true;
    }
    if (!parkedKeys.size) {
      observeWriteInCycle(tool, input, model, verifier, parentCallId, callId);
      return;
    }
    const active = captureCycle();
    const restoreActive = parkActiveForSwap(active);
    try {
      for (const key of parkedKeys) {
        const parked = parkedRoots.get(key);
        if (!parked) continue;
        applyCycle(parked);
        observeWriteInCycle(tool, input, model, verifier, parentCallId, callId);
        parkedRoots.set(key, captureCycle());
      }
    } finally {
      restoreActive();
      applyCycle(active);
    }
    if (hasActiveBucket) observeWriteInCycle(tool, input, model, verifier, parentCallId, callId);
    writeState(launchDir, ownerSession);
  };

  /**
   * Point the snapshot entry for one observed write at the file's current stamp (or drop
   * it when the write removed the file): the next scan then matches exactly this write,
   * and any later drift is a new, unattributed change. Null snapshot stays null.
   */
  const refreshSnapshot = (file: string): void => {
    if (!treeSnapshot || !root) return;
    // Ignored directories never enter a scan: refreshing one would phantom-delete next scan.
    if (file.split("/").some(isWalkIgnored)) return;
    // A descendant tracked root owns this subtree; the enclosing snapshot never holds it.
    const owner = ownerRootFor(path.resolve(root, file));
    if (owner && !samePath(owner, root)) return;
    const key = pathKey(file);
    try {
      const stat = fs.statSync(path.join(root, file));
      treeSnapshot.set(key, {
        mtime: stat.mtimeMs,
        size: stat.size,
        ctime: stat.ctimeMs,
        name: treeSnapshot.get(key)?.name ?? file,
      });
    } catch {
      treeSnapshot.delete(key);
    }
  };

  const scanVisible = (file: string): boolean => !file.split("/").some(isWalkIgnored);

  /** Whether a target's current stamp already differs from the snapshot before its call runs. */
  const snapshotDiffers = (file: string): boolean => {
    if (!treeSnapshot || !root) return false;
    const previous = treeSnapshot.get(pathKey(file));
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(path.join(root, file));
    } catch {
      stat = undefined;
    }
    if (!previous) return stat !== undefined;
    if (!stat) return true;
    return !sameStamp(previous, {
      mtime: stat.mtimeMs,
      size: stat.size,
      ctime: stat.ctimeMs,
      name: previous.name,
    });
  };

  /**
   * At a mutating call's start, stat only its targets: a diff already present is recorded
   * unattributed under this call's seq, so the attributed completion cannot absorb it.
   * Parallel calls on one file share the snapshot until their completions refresh it, so
   * a sibling's earlier completion never reads as an external change to the next onset.
   */
  const onsetCheckInCycle = (tool: string, input: unknown, callId: string): void => {
    seq += 1;
    const onsetSeq = seq;
    if (callId) onsetByCall.set(callId, onsetSeq);
    if (armed === "off" || !root || !ownerSession || !treeSnapshot) return;
    const project = root;
    // Explicitly written or approved paths are never transient-filtered here either:
    // drift landing before this call must survive as its own unattributed record.
    const explicitHere = new Set(mutations.map((m) => pathKey(m.path)));
    if (accumulatedApproval && samePath(accumulatedApproval.root, project)) {
      for (const key of accumulatedApproval.entries.keys()) explicitHere.add(key);
    }
    const eligible = extractMutationPaths(tool, input)
      .filter((target) => target !== "<unknown>" && !isReceiptPath(target))
      .map((target) => path.resolve(launchDir, target))
      .filter((abs) => {
        const owner = ownerRootFor(abs);
        return !owner || samePath(owner, project);
      })
      .map((abs) => relativeTo(project, abs))
      .filter(
        (file) =>
          file !== ".." &&
          !file.startsWith("../") &&
          !path.isAbsolute(file) &&
          pathKey(file) !== ".git" &&
          !pathKey(file).startsWith(".git/") &&
          scanVisible(file),
      );
    // Tracked transient candidates are consulted in one batch at this boundary too:
    // external drift on a tracked log must never be absorbed by this call's write.
    const transientCands = eligible.filter((file) => isTransientArtifact(file) && !explicitHere.has(pathKey(file)));
    const tracked = transientCands.length ? trackedBatch(project, transientCands) : null;
    const files = eligible.filter(
      (file) =>
        !isTransientArtifact(file) || explicitHere.has(pathKey(file)) || tracked === null || tracked.has(pathKey(file)),
    );
    let created = false;
    for (const file of files) {
      if (!snapshotDiffers(file)) continue;
      if (mutations.some((m) => m.fromScan === true && m.model === null && pathKey(m.path) === pathKey(file))) continue;
      mutations.push({ seq: onsetSeq, tool: "filesystem", path: file, model: null, fromScan: true });
      created = true;
    }
    if (created) {
      clearObservedReceipt();
      lastMutationAt = Date.now();
      refreshBlockBudget(ownerSession);
      writeState(launchDir, ownerSession);
    }
  };

  /** Onset routing mirrors observeWrite: each owner cycle records its own onset seq. */
  const onsetCheck = (tool: string, input: unknown, callId: string): void => {
    if (armed === "off" || !root || !ownerSession) {
      onsetCheckInCycle(tool, input, callId);
      return;
    }
    const parkedKeys = new Set<string>();
    let hasActiveBucket = false;
    for (const target of extractMutationPaths(tool, input)) {
      if (target === "<unknown>" || isReceiptPath(target)) {
        hasActiveBucket = true;
        continue;
      }
      const owner = ownerRootFor(path.resolve(launchDir, target));
      if (!owner || samePath(owner, root)) {
        hasActiveBucket = true;
        continue;
      }
      for (const [key, cycle] of parkedRoots) {
        if (cycle.root && samePath(cycle.root, owner)) parkedKeys.add(key);
      }
    }
    if (!parkedKeys.size) {
      onsetCheckInCycle(tool, input, callId);
      return;
    }
    const active = captureCycle();
    const restoreActive = parkActiveForSwap(active);
    try {
      for (const key of parkedKeys) {
        const parked = parkedRoots.get(key);
        if (!parked) continue;
        applyCycle(parked);
        onsetCheckInCycle(tool, input, callId);
        parkedRoots.set(key, captureCycle());
      }
    } finally {
      restoreActive();
      applyCycle(active);
    }
    if (hasActiveBucket) onsetCheckInCycle(tool, input, callId);
    writeState(launchDir, ownerSession);
  };

  /** A same-family or author-as-reviewer main review needs operator acceptance for this revision. */
  const fallbackNeedsAccept = (ctx: { models: ModelFacade }, callId: unknown): boolean => {
    try {
      const reviewerId = text(callId) ? mainCalls.get(text(callId) as string) : undefined;
      if (!reviewerId) return true;
      const reviewer = ctx.models.resolve(reviewerId);
      const reviewerFamily = reviewer ? ctx.models.family(reviewer) : null;
      if (!reviewerFamily) return true;
      for (const mutation of mutations) {
        if (mutation.model !== null && reviewerId && mutation.model === reviewerId) return true;
        const author = mutation.model ? ctx.models.resolve(mutation.model) : null;
        const authorFamily = author ? ctx.models.family(author) : null;
        if (!authorFamily || authorFamily === reviewerFamily) return true;
      }
      return false;
    } catch {
      return true;
    }
  };

  const onVerifierProviderFailure = (parent: string | null, message: string): void => {
    if (armed === "off" || !ownerSession || !parent || parent !== latestVerifierParent || observedReceipt) return;
    if (!PROVIDER_FAILURE_RE.test(message)) return;
    fallbackReview = { parent, revision: revisionFor(ownerSession) };
  };

  const observers = observeSubagents(
    pi.events,
    observeWrite,
    (tool, input, callId) => onsetCheck(tool, input, callId),
    onVerifierProviderFailure,
    (tool, model, verifier, input) => {
      if (!countsAsCapable(tool, input)) return;
      if (verifier) {
        if (!verifierWindow || verifierWindow.end !== null) verifierWindow = { start: seq, end: null };
        return;
      }
      if (armed !== "off") recordCandidate(model);
    },
    (agent) => {
      if (agent !== VERIFIER_AGENT || !verifierWindow || verifierWindow.end !== null) return;
      try {
        // Closing scan: unknowns the verifier's shell work created get a seq inside the
        // window; with no escaped change this clears nothing, receipt included.
        if (armed !== "off" && ownerSession && root) collect(launchDir, ownerSession);
      } catch (error) {
        pi.logger.warn("[verdict] verifier window close scan failed", error);
      }
      verifierWindow.end = seq;
    },
  );

  const trackTaskParent = (callId: string): void => {
    if (!callId) return;
    observers.track(callId);
    trackedTaskParents.add(callId);
  };

  // Running-subagent registry for switch guards: only tracked parents count.
  pi.events.on("task:subagent:lifecycle", (data: unknown) => {
    const payload = record(data);
    const id = text(payload?.id);
    if (!payload || !id) return;
    if (payload.status === "started") {
      const parent = text(payload.parentToolCallId);
      if (parent && trackedTaskParents.has(parent)) runningSubagents.add(id);
      return;
    }
    if (payload.status === "completed" || payload.status === "failed" || payload.status === "aborted") {
      runningSubagents.delete(id);
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (armed === "off" || ctx.sessionManager.getSessionId() !== ownerSession) return;
    const message = event.message;
    if (message.role !== "assistant") return;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      const call = record(block);
      if (!call || call.type !== "toolCall") continue;
      const name = text(call.name);
      const id = text(call.id);
      if (name && id && MUTATING_TOOLS[name]) {
        mainCalls.set(id, message.provider && message.model ? `${message.provider}/${message.model}` : null);
      }
      if (name && READONLY_TOOLS[name] !== true && countsAsCapable(name, call.arguments)) {
        recordCandidate(message.provider && message.model ? `${message.provider}/${message.model}` : null);
      }
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== ownerSession || !MUTATING_TOOLS[event.toolName]) return;
    if (armed === "off") {
      if (!event.isError) dropsRemembered(event.toolName, event.input);
      return;
    }
    const model = mainCalls.get(event.toolCallId);
    mainCalls.delete(event.toolCallId);
    if (!event.isError) observeWrite(event.toolName, event.input, model ?? null, false, null, event.toolCallId);
  });

  /** The one scan per call: returns its stamps for review comparison, base and remembered state. */
  const collect = (cwd: string, sessionId: string): StampScan | null => {
    if (!root || !treeSnapshot) return null;
    const before = treeSnapshot;
    const after = scanOwned(root);
    // A provisional the onset check already recorded for this diff is not duplicated.
    // Transient churn is filtered here, at the scan call site — except for paths this
    // cycle explicitly wrote, whose drift is a real unattributed change.
    const explicitPaths = new Set(mutations.map((m) => pathKey(m.path)));
    if (accumulatedApproval && samePath(accumulatedApproval.root, root)) {
      for (const key of accumulatedApproval.entries.keys()) explicitPaths.add(key);
    }
    const rawEscaped = escapedPaths(before, after).filter(
      (file) => !mutations.some((m) => m.fromScan === true && m.model === null && pathKey(m.path) === pathKey(file)),
    );
    const transientCands = rawEscaped.filter((file) => isTransientArtifact(file) && !explicitPaths.has(pathKey(file)));
    const tracked = transientCands.length ? trackedBatch(root, transientCands) : null;
    // Git-ignored untracked output (bin/obj churn, created or cleaned away):
    // one stdin batch classifies every candidate, HEAD/index deletions still
    // count, and a git failure filters nothing. Explicit paths were excluded above.
    const ignored = ignoredChangedPaths(root, before, after, explicitPaths);
    const escaped = rawEscaped.filter(
      (file) =>
        ignored?.has(pathKey(file)) !== true &&
        (!isTransientArtifact(file) ||
          explicitPaths.has(pathKey(file)) ||
          tracked === null ||
          tracked.has(pathKey(file))),
    );
    treeSnapshot = after;
    if (!escaped.length) return after;
    seq += 1;
    for (const file of escaped) mutations.push({ seq, tool: "filesystem", path: file, model: null, fromScan: true });
    clearObservedReceipt();
    lastMutationAt = Date.now();
    refreshBlockBudget(sessionId);
    writeState(cwd, sessionId);
    return after;
  };

  const NO_ROOT_GUIDE =
    "Verdict: no project root is fixed yet, and the user is not the directory service. Discover the project with read-only tools (read, grep, glob, find), then fix the root by delegating with `Project root: <absolute existing dir>` as the first line of each executor task, by arming with /verdict on|once <folder>, or by starting with an edit/write whose absolute destination is inside the project. Read-only work and vault notes never need a root.";

  type Block = { block: true; reason: string };

  /** Whether `abs` lies inside directory `dir` (or is `dir` itself). */
  const insideDir = (dir: string, abs: string): boolean => {
    const rel = relativeTo(dir, abs);
    return rel === "" || (rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel));
  };

  /**
   * Nearest enclosing repository of `startDir`, or null when the climb first reaches a
   * vault (`.obsidian`) or the filesystem root: the launch vault folder is never
   * trusted as a project root, and a marker-less absolute path fixes nothing.
   */
  const climbProjectRoot = (startDir: string): string | null => {
    let dir = path.resolve(startDir);
    for (;;) {
      if (fs.existsSync(path.join(dir, ".obsidian"))) return null;
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  };

  /**
   * Pin `next` as the session root before execution. Switching parks the current root's
   * complete cycle and restores the target's parked cycle (revalidated against its disk
   * by `collect`) or primes a fresh base. Never called for an operator-pinned switch.
   */
  const fixRoot = (next: string, cwd: string, sessionId: string): void => {
    // A folder inside an already tracked root never becomes a root of its own: it
    // resolves to that enclosing tracked root (keeping its spelling, so the revision
    // is stable), which stays or becomes active and covers the file.
    const known = [root, ...[...parkedRoots.values()].flatMap((cycle) => [cycle.root])].find(
      (candidate): candidate is string => candidate !== null && samePath(candidate, path.resolve(next)),
    );
    const target = enclosingForResolution(path.resolve(next), cwd, sessionId) ?? known ?? path.resolve(next);
    if (root && samePath(root, target)) {
      if (pinnedBy !== "operator") {
        pinned = true;
        pinnedBy = "delegation";
        pi.appendEntry(ENTRY_TYPE, { mode: armed, root, pinned, pinnedBy });
        writeState(cwd, sessionId);
      }
      return;
    }
    // A clean default root is abandoned by narrowing, not parked: nothing was ever
    // recorded under it, so there is no cycle worth restoring.
    // Only narrowing inside the default may abandon it; leaving for an outside
    // project parks it like any other root.
    const abandonDefault =
      root !== null &&
      pinnedBy === null &&
      mutations.length === 0 &&
      !rememberedApproval &&
      !accumulatedApproval &&
      insideDir(root, target);
    if (root && !abandonDefault) {
      // Park even a vanished root: its pending cycle must surface as missing at
      // turn end, never be discarded silently at the switch.
      if (fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) collect(cwd, sessionId);
      parkedRoots.set(pathKey(root), captureCycle());
    }
    const key = pathKey(target);
    const parked = parkedRoots.get(key);
    if (parked) {
      parkedRoots.delete(key);
      const inFlight = [...mainCalls.entries()];
      applyCycle(parked);
      // The switching call itself is in flight (its author was registered at
      // message_end): merging it keeps a destination switch back attributed.
      for (const [callId, model] of inFlight) {
        if (!mainCalls.has(callId)) mainCalls.set(callId, model);
        if (model) candidateModels.add(model);
        else candidateUnknown = true;
      }
      root = target;
      pinned = true;
      pinnedBy = "delegation";
      // Disk drift while parked becomes unattributed here and drops its approval.
      collect(cwd, sessionId);
      pi.appendEntry(ENTRY_TYPE, { mode: armed, root, pinned, pinnedBy });
      writeState(cwd, sessionId);
      return;
    }
    for (const [key, cycle] of [...parkedRoots]) {
      if (cycle.root && cycle.pinnedBy === null && insideDir(cycle.root, target)) {
        // Sweep a parked clean default before deciding it may be dropped: a shell
        // change since it parked is recorded alteration, not cleanliness.
        const updated = collectParkedCycle(key, cwd, sessionId);
        if (
          updated &&
          updated.mutations.length === 0 &&
          !updated.rememberedApproval &&
          !updated.accumulatedApproval
        ) {
          parkedRoots.delete(key);
        }
      }
    }
    baseline({ keepObservers: true, keepInFlight: true });
    root = target;
    pinned = true;
    pinnedBy = "delegation";
    primeBase();
    pi.appendEntry(ENTRY_TYPE, { mode: armed, root, pinned, pinnedBy });
    writeState(cwd, sessionId);
  };

  /** Why a switch away from the active root must wait, or null when it may park and switch. */
  const switchBlock = (next: string): string | null => {
    if (pinnedBy === "operator") {
      return `Verdict: the project root is pinned to ${root} by the operator; a divergent declaration (${next}) is never accepted. Settle ${root} first, then re-arm with /verdict on|once ${next} for the other project in its own round.`;
    }
    if (runningSubagents.size > 0) {
      return `Verdict: a subagent is still running against ${root}; switching the root to ${next} now would orphan it before its result lands. Let it finish (or settle ${root}), then retry.`;
    }
    if (verifierWindow && verifierWindow.end === null) {
      return `Verdict: the verifier window is still open against ${root}; switching the root to ${next} now would cut its review short. Let it finish, then retry.`;
    }
    if (liveRunningJobs().length) {
      return `Verdict: background work is still running against ${root}; switching the root to ${next} now would orphan it before its first mutation lands. Let it finish (or settle ${root}), then retry.`;
    }
    return null;
  };

  const PROJECT_ROOT_LINE_RE = /^[ \t]*Project root:[ \t]*(\S(?:.*\S)?)[ \t]*$/;

  type TaskDecl = { kind: "valid"; root: string } | { kind: "invalid" } | { kind: "none" };

  /** Classify one executor item by its first line (task text, or first step). */
  const taskDeclOf = (entry: Record<string, unknown>): TaskDecl => {
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    const raw = entry.task !== undefined ? entry.task : steps.length ? steps[0] : undefined;
    const value = text(raw);
    if (value === undefined) return { kind: "none" };
    const dir = value.split(/\r?\n/, 1)[0]?.match(PROJECT_ROOT_LINE_RE)?.[1]?.trim();
    if (dir === undefined) return { kind: "none" };
    if (!path.isAbsolute(dir)) return { kind: "invalid" };
    const resolved = path.resolve(dir);
    if (resolved === path.parse(resolved).root) return { kind: "invalid" };
    return fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()
      ? { kind: "valid", root: resolved }
      : { kind: "invalid" };
  };

  /** Fix, confirm or refuse the root a `task` call declares, before any executor runs. */
  const resolveTaskRoot = (input: unknown, cwd: string, sessionId: string): Block | null => {
    const args = record(input);
    const items = args ? (Array.isArray(args.tasks) ? args.tasks : [args]) : [];
    const decls = items
      .map((item) => record(item))
      .filter((entry): entry is Record<string, unknown> => entry !== undefined)
      .map(taskDeclOf);
    const hasRoot = Boolean(root && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory());
    if (decls.some((d) => d.kind === "invalid")) {
      return {
        block: true,
        reason:
          "Verdict: this task call carries a `Project root:` first line that does not name an existing absolute directory. Fix the line on every executor, or drop it and let the already fixed root bind the call; an invalid declaration never executes unbound.",
      };
    }
    const valid = new Map<string, string>();
    for (const d of decls) {
      if (d.kind !== "valid") continue;
      // A declaration inside an already tracked root binds that outer root.
      const effective = enclosingForResolution(d.root, cwd, sessionId) ?? d.root;
      valid.set(pathKey(effective), effective);
    }
    if (valid.size > 1) {
      return {
        block: true,
        reason: `Verdict: this task call names several project roots (${[...valid.values()].join(", ")}). Separate them: one root per delegation round, settled before the next starts. Discover which project each piece belongs to with read-only tools; do not mix roots in one call.`,
      };
    }
    if (valid.size === 0) {
      if (hasRoot) return null;
      return { block: true, reason: `${NO_ROOT_GUIDE} This task call carried no valid \`Project root:\` first line.` };
    }
    let next = "";
    for (const value of valid.values()) next = value;
    if (hasRoot && root && samePath(root, next)) {
      if (!pinned) {
        pinned = true;
        pinnedBy = "delegation";
        pi.appendEntry(ENTRY_TYPE, { mode: armed, root, pinned, pinnedBy });
        writeState(cwd, sessionId);
      }
      return null;
    }
    // A divergent declaration binds the whole batch: silent executors may not ride
    // along on a switch (or a default root) they never declared.
    if (hasRoot && decls.some((d) => d.kind === "none")) {
      return {
        block: true,
        reason: `Verdict: one executor declares ${next} but another in this batch carries no \`Project root:\` line. Every executor must declare the same root as its first line before any of them runs; add the line to each, then retry.`,
      };
    }
    if (!hasRoot) {
      // No root is fixed yet: every executor in the batch must declare this same root.
      // One declared plus one silent would let the silent one run without a bond.
      if (decls.some((d) => d.kind === "none")) {
        return {
          block: true,
          reason: `Verdict: one executor declares ${next} but another in this batch carries no \`Project root:\` line. Every executor must declare the same root as its first line before any of them runs; add the line to each, then retry.`,
        };
      }
      fixRoot(next, cwd, sessionId);
      return null;
    }
    const refused = switchBlock(next);
    if (refused) return { block: true, reason: refused };
    fixRoot(next, cwd, sessionId);
    return null;
  };

  /**
   * Fix or refuse the root for a direct mutating call from its absolute destinations,
   * before the write runs. Destinations inside the launch vault fix nothing and stay
   * free; explicit writes are still recorded by the observed-write path afterwards.
   */
  const resolveToolRoot = (tool: string, input: unknown, cwd: string, sessionId: string): Block | null => {
    const targets = extractMutationPaths(tool, input).filter(
      (target) => target !== "<unknown>" && !isReceiptPath(target),
    );
    const candidates = new Map<string, string>();
    let outsideWithoutRoot = false;
    let sawCurrentRoot = false;
    for (const target of targets) {
      const abs = path.resolve(launchDir, target);
      // Relative destinations resolve against the launch directory: inside the fixed
      // root they vote for it, so a mixed relative+absolute patch cannot switch away.
      if (!path.isAbsolute(target) && !root) continue;
      // Every destination votes by its owner: the innermost tracked root holding
      // it (a parked outer root included), else the climb from its folder.
      const climbed = enclosingForResolution(abs, cwd, sessionId) ?? climbProjectRoot(path.dirname(abs));
      if (climbed) {
        if (root && samePath(root, climbed)) sawCurrentRoot = true;
        else candidates.set(pathKey(climbed), climbed);
      } else if (root && insideDir(root, abs)) {
        // Inside a clean default root but in no inner repository: the destination
        // does not narrow, so it still votes for the current root — a patch mixing
        // it with another project names both roots and is refused.
        sawCurrentRoot = true;
      } else if (!insideDir(launchDir, abs)) {
        outsideWithoutRoot = true;
      }
    }
    if (candidates.size > 1 || (sawCurrentRoot && candidates.size === 1)) {
      return {
        block: true,
        reason: `Verdict: this call's destinations span several project roots (${[...(sawCurrentRoot && root ? [root] : []), ...candidates.values()].join(", ")}). Separate them into one call per project, settled in its own round.`,
      };
    }
    if (candidates.size === 1) {
      let next = "";
      for (const value of candidates.values()) next = value;
      if (!root) {
        fixRoot(next, cwd, sessionId);
        return null;
      }
      const refused = switchBlock(next);
      if (refused) return { block: true, reason: refused };
      fixRoot(next, cwd, sessionId);
      return null;
    }
    if (!root && outsideWithoutRoot) {
      return {
        block: true,
        reason: `${NO_ROOT_GUIDE} This destination is absolute but enclosed by no repository, so it fixes no root by itself.`,
      };
    }
    return null;
  };

  /**
   * Receipt-only gate over `authorIds` (family veto per attributed author): the shared
   * core of full evaluation and of the partial slice, which must prove the same pass
   * while ignoring unattributed mutations for the veto. The receipt on disk is never
   * read here: only the content captured on the verifier's own write can approve, so
   * rewriting the file afterwards cannot forge a pass.
   */
  const evaluateReceipt = (
    ctx: { cwd: string; models: ModelFacade },
    sessionId: string,
    authorIds: Iterable<string | null>,
  ): GateResult => {
    const authors = new Set(authorIds);
    if (!observedReceipt) {
      return { ok: false, code: "unknown-verifier", detail: "no identified verifier wrote this receipt" };
    }
    let parsed: Receipt | undefined;
    try {
      parsed = record(JSON.parse(observedReceipt.raw)) as Receipt | undefined;
    } catch {
      parsed = undefined;
    }
    if (!parsed) {
      return { ok: false, code: "invalid-receipt", detail: "the verifier receipt observed on write is not valid JSON" };
    }
    const gate = checkReceipt(parsed, {
      revision: revisionFor(sessionId),
      lastMutationAt,
      lastVerifierAt,
      receiptMtime: observedReceipt.at,
      receiptLabel: sessionLabel(ctx.cwd, sessionId, RECEIPT_FILE),
    });
    if (!gate.ok) return gate;
    if (receiptReviewer === "main") {
      if (!observedReceipt.model) {
        return {
          ok: false,
          code: "unknown-reviewer",
          detail: "main-session reviewer identity was not observed on the receipt write",
        };
      }
      // Accepted at the receipt write's tool_call for exactly this revision.
      if (acceptedFallbackRevision !== revisionFor(sessionId)) {
        return {
          ok: false,
          code: "non-independent",
          detail: "main-session review was not accepted as non-independent for this revision",
        };
      }
      return gate;
    }
    // No separate stamp comparison here: stop and query collect before evaluating, and
    // collect turns any stamp drift since the snapshot into an unattributed mutation
    // that clears the receipt — so a drifted tree cannot pass this gate.
    try {
      const reviewer = observedReceipt.model && ctx.models.resolve(observedReceipt.model);
      const verifier = reviewer ? ctx.models.family(reviewer) : null;
      if (!verifier) return { ok: false, code: "unknown-verifier", detail: "no identified verifier wrote this receipt" };
      for (const id of authors) {
        // Unattributed ids never veto the receipt: their paths are excluded per
        // path by the caller, and a null family would read as "unknown family".
        if (id === null) continue;
        const model = ctx.models.resolve(id);
        const result = applyFamilyVeto(gate, { author: model ? ctx.models.family(model) : null, verifier });
        if (!result.ok) return result;
      }
      return gate;
    } catch {
      return { ok: false, code: "unknown-family", detail: "could not resolve the observed models" };
    }
  };

  const evaluate = (ctx: { cwd: string; models: ModelFacade }, sessionId: string): GateResult => {
    const authors = new Set(mutations.map((mutation) => mutation.model));
    if (authors.has(null)) {
      return {
        ok: false,
        code: "unknown-author",
        detail: "unattributed changes have no confirmed author; they can be reviewed but never verified",
      };
    }
    return evaluateReceipt(ctx, sessionId, authors);
  };

  /**
   * Fully attributed paths of the current revision after an authentic independent
   * pass on exactly this revision: verifier-written receipt (never the main
   * fallback), valid named checks, no family conflict for any attributed author.
   * While off, no collect scanned drift into mutations, so the disk must still
   * match the review photograph. Recomputed from live state at every query —
   * never stored as approval — so turn end, root swaps and later drift all
   * re-decide it. Running jobs are excluded by the caller (pending there).
   */
  const partialAttribution = (sessionId: string, scanned: StampScan | null): string[] => {
    if (receiptReviewer !== "verifier" || !observedReceipt?.model || !liveModels || !root) return [];
    const gate = evaluateReceipt(
      { cwd: liveCwd || launchDir, models: liveModels },
      sessionId,
      mutations.map((mutation) => mutation.model),
    );
    if (!gate.ok) return [];
    if (armed === "off") {
      if (!reviewedStamps || !scanned) return [];
      const keep = new Set([...mutations.map((mutation) => pathKey(mutation.path)), ...(approvedKeepPaths(root) ?? [])]);
      if (stampChanged(reviewedStamps, scanned, keep, ignoredChangedPaths(root, reviewedStamps, scanned, keep))) return [];
    }
    const fully = new Map<string, { path: string; attributed: boolean }>();
    for (const mutation of mutations) {
      const key = pathKey(mutation.path);
      const entry = fully.get(key) ?? {
        path: scanned?.get(key)?.name ?? mutation.path,
        attributed: mutation.model !== null,
      };
      entry.attributed = entry.attributed && mutation.model !== null;
      fully.set(key, entry);
    }
    return [...fully.values()].filter((entry) => entry.attributed).map((entry) => entry.path);
  };

  /**
   * Whether the current revision carries an authentic `fail`: content captured on the
   * observed verifier (or accepted main-fallback) write only — a receipt rewritten on
   * disk can never forge one — bound to exactly this revision, with named checks and
   * no later mutation (any drift clears/revises the receipt first, in the active or a
   * parked cycle alike, since `RootCycle` carries the receipt fields whole). The family
   * veto guards passes only: a fail only ever blocks publishing, so no veto applies.
   * The receipt is re-judged per query; only the fail's revision is remembered, as a
   * veto across re-review attempts, so nothing in the cycle can forget it before a
   * partner asks. No receipt, a pass, or a stale/spoofed receipt reads false.
   */
  const authenticTechnicalFailure = (
    sessionId: string,
    scanned?: StampScan | null,
    includeSticky = true,
  ): boolean => {
    if (!mutations.length) return false;
    const revision = revisionFor(sessionId);
    // While off no collect turns drift into mutations, so the disk must still match
    // the review photograph — the same guard `partialAttribution` applies to a pass.
    if (armed === "off") {
      if (!reviewedStamps || !scanned || !root) return false;
      const keep = new Set([...mutations.map((mutation) => pathKey(mutation.path)), ...(approvedKeepPaths(root) ?? [])]);
      if (stampChanged(reviewedStamps, scanned, keep, ignoredChangedPaths(root, reviewedStamps, scanned, keep))) return false;
    }
    // A fail already observed for this revision stays a veto across a new verifier
    // attempt (the spawn clears the receipt fields) until a pass replaces it or the
    // revision moves. Unlike `partialPaths` it is a veto, never a permission, so the
    // jobs branch attaches it too instead of hiding it while work runs.
    if (includeSticky && failureRevision === revision) return true;
    if (!observedReceipt?.model || !receiptReviewer) return false;
    let parsed: Receipt | undefined;
    try {
      parsed = record(JSON.parse(observedReceipt.raw)) as Receipt | undefined;
    } catch {
      return false;
    }
    if (!parsed || parsed.revision !== revision || parsed.verdict !== "fail") return false;
    const checks = list(parsed.checks);
    if (!checks.length || checks.some((check) => typeof check !== "string" || check.trim() === "")) return false;
    if (lastVerifierAt < lastMutationAt || observedReceipt.at < lastMutationAt) return false;
    if (receiptReviewer === "main" && acceptedFallbackRevision !== revision) return false;
    return true;
  };

  /**
   * Keep the sticky fail veto in step with each newly captured receipt. The veto is
   * cleared only by a receipt that passes the full receipt gate (`evaluateReceipt`):
   * a `pass` without checks, for another revision, from a forbidden family, or without
   * an accepted fallback can never erase a prior authentic fail for this revision —
   * a mere write replaces nothing. The full `evaluate` is not used: with mixed
   * authorship a valid independent pass still clears the fail (the revision then
   * answers `partialPaths`, never `verified`).
   */
  const noteObservedReceipt = (): void => {
    if (!ownerSession || !observedReceipt) return;
    // The just-captured receipt itself, never the sticky veto it may be replacing.
    if (authenticTechnicalFailure(ownerSession, undefined, false)) {
      failureRevision = revisionFor(ownerSession);
      return;
    }
    if (!liveModels) return;
    try {
      const gate = evaluateReceipt(
        { cwd: liveCwd || launchDir, models: liveModels },
        ownerSession,
        mutations.map((mutation) => mutation.model),
      );
      if (gate.ok) failureRevision = null;
    } catch {
      // Unprovable pass: the prior authentic fail for this revision stands.
    }
  };

  const baseQueryResponse = (
    sessionId: string,
    result: VerdictQueryResult,
    reason: string,
    extra?: Partial<VerdictQueryResponse>,
  ): VerdictQueryResponse => ({
    version: 1,
    sessionId,
    mode: armed,
    root: root ?? null,
    revision: mutations.length ? revisionFor(sessionId) : null,
    result,
    reason,
    changes: mutations.length,
    authors: distinctAuthors(mutations),
    verifier: verifierModel,
    reviewer: observedReceipt ? receiptReviewer : null,
    independent:
      receiptReviewer === "verifier"
        ? true
        : receiptReviewer === "main" && observedReceipt?.model
          ? fallbackIndependent
          : false,
    mainReview:
      fallbackReview !== null && mutations.length > 0 && fallbackReview.revision === revisionFor(sessionId),
    paths: [],
    pinned,
    pinnedBy,
    ...extra,
  });

  const buildQueryResponse = (sessionId: string): VerdictQueryResponse => {
    const respondWith = (
      result: VerdictQueryResult,
      reason: string,
      extra?: Partial<VerdictQueryResponse>,
    ): VerdictQueryResponse => baseQueryResponse(sessionId, result, reason, extra);
    // One scan feeds authorship (inside collect), the review comparison and the
    // remembered-approval comparison below; nothing re-scans after evaluating.
    let scanned: StampScan | null = null;
    if (armed !== "off") {
      scanned = collect(launchDir || liveCwd, sessionId);
      if (!scanned && root) scanned = scanOwned(root);
    }
    let approved: RememberedApproval | null = null;
    if (rememberedApproval) {
      const prev = rememberedApproval;
      if (root && !samePath(root, prev.root)) {
        rememberedApproval = null;
        accumulatedApproval = null;
      } else {
        scanned ??= scanOwned(prev.root);
        const filters = stampFilters(prev.root, prev.scan, scanned);
        if (stampChanged(prev.scan, scanned, filters.keep, filters.exclude)) {
          rememberedApproval = null;
          // Accumulated paths stay: their own stamps decide at the next query or approval.
          // No snapshot hand-off needed: the approved base was seeded at approval, so
          // collect above already recorded any mtime change as unattributed.
        } else {
          approved = prev;
        }
      }
    }
    // A swapped-in parked cycle can carry mutations while off (once disarmed by another
    // root); those still evaluate below instead of hiding behind "off".
    if (armed === "off" && mutations.length && root) scanned ??= scanOwned(root);
    if (armed === "off" && !approved && mutations.length === 0) return respondWith("off", "verdict is off and no approval is remembered");
    if (!root) {
      return respondWith(
        "needs-project",
        "no project root selected: fix one with a `Project root:` task line, an absolute-destination edit, a restored session, or /verdict on|once <folder>",
      );
    }
    const running = liveRunningJobs();
    if (running.length) {
      const ids = running.map((job) => text(record(job)?.id) ?? "job").join(", ");
      // A fail is a veto, not a permission: it stays attached while jobs run, so
      // starting unrelated work can never open a publish window the fail had closed.
      const failureExtra = authenticTechnicalFailure(sessionId, scanned)
        ? { technicalFailure: true as const }
        : undefined;
      if (blocks >= MAX_BLOCKS) {
        return respondWith("unverified", `background work still running (${ids}); block budget exhausted`, failureExtra);
      }
      return respondWith("pending", `background work still running (${ids})`, failureExtra);
    }
    if (approved && mutations.length === 0) {
      return respondWith("verified", `verified revision ${approved.revision}`, {
        root: approved.root,
        revision: approved.revision,
        changes: approved.changes,
        authors: [...approved.authors],
        verifier: approved.verifier,
        reviewer: approved.reviewer,
        independent: approved.independent,
        mainReview: false,
        paths: [...mergedApprovalPaths(accumulatedApproval, [], scanned, approved.root).values()].map((entry) => entry.path),
      });
    }
    if (mutations.length === 0) return respondWith("clean", "armed with no changes");
    if (!liveModels) throw new Error("verdict query has no live model context");
    const gate = evaluate({ cwd: liveCwd || launchDir, models: liveModels }, sessionId);
    if (gate.ok) {
      // Defense in depth while off: no collect ran, so a receipt alone must never
      // answer verified — the disk must still match the review photograph.
      if (armed === "off") {
        scanned ??= root ? scanOwned(root) : null;
        const keep = new Set([...mutations.map((mutation) => pathKey(mutation.path)), ...(root ? approvedKeepPaths(root) ?? [] : [])]);
        const exclude =
          root && reviewedStamps && scanned ? ignoredChangedPaths(root, reviewedStamps, scanned, keep) : new Set<string>();
        if (!root || !reviewedStamps || !scanned || stampChanged(reviewedStamps, scanned, keep, exclude)) {
          return respondWith("pending", "disk differs from the review photograph; a receipt alone does not revalidate while verdict is off");
        }
      }
      return respondWith("verified", `verified revision ${revisionFor(sessionId)}`, {
        paths: [
          ...mergedApprovalPaths(accumulatedApproval, mutations.map((mutation) => mutation.path), scanned, root).values(),
        ].map((entry) => entry.path),
      });
    }
    // Unattributed changes never authorize publishing the whole revision; whether
    // they read pending or unverified depends solely on the one-review ask/attempt
    // state below. An unverified answer may still carry the fully attributed slice
    // (`partialPaths`) when an authentic independent pass covers this revision.
    const partialExtra = (): Partial<VerdictQueryResponse> | undefined => {
      const partialPaths = partialAttribution(sessionId, scanned);
      return partialPaths.length ? { partialPaths } : undefined;
    };
    // An authentic fail on this revision rides every non-approved answer (jobs branch
    // above attaches it too) so a partner blocks on the failure itself instead of mistaking
    // mixed authorship for "review still owed". `evaluate` keeps its unknown-author
    // precedence for the stop one-review settle; this only labels the query answer.
    const withFailure = (extra?: Partial<VerdictQueryResponse>): Partial<VerdictQueryResponse> | undefined => {
      const failure = authenticTechnicalFailure(sessionId, scanned);
      if (!failure && !extra) return undefined;
      return { ...extra, ...(failure ? { technicalFailure: true as const } : {}) };
    };
    if (blocks >= MAX_BLOCKS) {
      return respondWith(
        "unverified",
        gate.detail,
        gate.code === "unknown-author" ? withFailure(partialExtra()) : withFailure(),
      );
    }
    if (gate.code === "unknown-author") {
      // Reading the query never consumes the one review: pending until it was asked
      // (at turn end) or attempted, unverified from then on, without insisting.
      return reviewAttempted()
        ? respondWith("unverified", gate.detail, withFailure(partialExtra()))
        : respondWith(
            "pending",
            `${gate.detail}; a single normal review may still be requested at turn end`,
            withFailure(),
          );
    }
    return respondWith(
      "pending",
      fallbackReview
        ? `${gate.detail}; verifier unavailable: main session may verify and write the receipt`
        : gate.detail,
      withFailure(),
    );
  };

  // Synchronous by construction: the bus runs sync listeners before emit returns, and a
  // listener throw is contained by the bus, so this handler answers or stays silent, never throws.
  pi.events.on(QUERY_CHANNEL, (data: unknown) => {
    const payload = record(data);
    const sessionId = text(payload?.sessionId);
    if (!payload || payload.version !== 1 || !sessionId || typeof payload.respond !== "function") return;
    if (subInstance || !ownerSession || sessionId !== ownerSession) return;
    const requested = text(payload.root);
    let response: VerdictQueryResponse;
    if (requested !== undefined) {
      const asked = path.resolve(launchDir || liveCwd, requested);
      // A folder inside a tracked root answers for that enclosing root, never for
      // a root of its own; the response carries the enclosing root.
      const target = ownerRootFor(asked) ?? asked;
      const parkedTarget = parkedRoots.get(pathKey(target));
      if (parkedTarget && vanishedApprovedClean(parkedTarget, pathKey(target))) parkedRoots.delete(pathKey(target));
      if (root && samePath(root, target)) {
        try {
          response = buildQueryResponse(sessionId);
        } catch (error) {
          response = baseQueryResponse(sessionId, "error", error instanceof Error ? error.message : String(error), { mainReview: false });
        }
      } else if (parkedRoots.has(pathKey(target))) {
        // Answer for the parked root from its own cycle: swap in, build, swap back.
        const active = captureCycle();
        const parked = parkedRoots.get(pathKey(target)) as RootCycle;
        // The active cycle joins the parked map for this answer only, so ownership
        // checks see every tracked root; any prior entry is restored in `finally`.
        const restoreActive = parkActiveForSwap(active);
        try {
          applyCycle(parked);
          try {
            response = buildQueryResponse(sessionId);
          } catch (error) {
            response = baseQueryResponse(sessionId, "error", error instanceof Error ? error.message : String(error), { mainReview: false });
          }
          parkedRoots.set(pathKey(target), captureCycle());
        } finally {
          restoreActive();
          applyCycle(active);
          writeState(launchDir || liveCwd, sessionId);
        }
      } else {
        // Never tracked: answer for that root alone, never with another project's data.
        response = baseQueryResponse(
          sessionId,
          armed === "off" ? "off" : "clean",
          armed === "off" ? "verdict is off and this root was never tracked" : "armed with no tracked changes for this root",
          { root: asked, revision: null, changes: 0, authors: [], verifier: null, reviewer: null, independent: false, mainReview: false, paths: [], pinned: false, pinnedBy: null },
        );
      }
    } else {
      try {
        response = buildQueryResponse(sessionId);
      } catch (error) {
        response = baseQueryResponse(
          sessionId,
          "error",
          error instanceof Error ? error.message : String(error),
          { mainReview: false },
        );
      }
    }
    try {
      (payload.respond as VerdictQueryPayload["respond"])(response);
    } catch {
      // The caller's callback failed; the bus contains listener throws either way.
    }
  });

  // Synchronous health handshake for the same session's main instance only: it reads
  // in-memory binding state and nothing else — no scan, no state file, no entry, no
  // approval, no `once` spend. Malformed or foreign requests are ignored silently;
  // silence never proves absence, only that no compatible answer arrived.
  pi.events.on(HEALTH_CHANNEL, (data: unknown) => {
    const payload = record(data);
    const sessionId = text(payload?.sessionId);
    if (!payload || payload.version !== 1 || !sessionId || typeof payload.respond !== "function") return;
    if (subInstance || !ownerSession || sessionId !== ownerSession) return;
    try {
      (payload.respond as VerdictHealthPayload["respond"])({
        version: 1,
        sessionId,
        mode: armed,
        root: root ?? null,
        pinned,
        pinnedBy,
        roots: [
          ...(root ? [{ root, state: "active" as const }] : []),
          ...[...parkedRoots.values()].flatMap((parked) =>
            parked.root ? [{ root: parked.root, state: "parked" as const }] : [],
          ),
        ],
      });
    } catch {
      // The caller's callback failed; the bus contains listener throws either way.
    }
  });

  /** One synchronous `maestro:health` probe for this session; null = absent or incompatible. */
  const probeMaestro = (sessionId: string): VerdictHealthResponse | null => {
    const found: VerdictHealthResponse[] = [];
    try {
      pi.events.emit(MAESTRO_HEALTH_CHANNEL, {
        version: 1,
        sessionId,
        respond: (answer: unknown) => {
          const body = record(answer);
          const mode = text(body?.mode);
          if (
            !body ||
            body.version !== 1 ||
            text(body.sessionId) !== sessionId ||
            (mode !== "off" && mode !== "once" && mode !== "on") ||
            !(body.root === null || typeof body.root === "string") ||
            typeof body.pinned !== "boolean"
          ) {
            return;
          }
          const by = text(body.pinnedBy);
          found.push({
            version: 1,
            sessionId,
            mode,
            root: body.root as string | null,
            pinned: body.pinned,
            // An old Verdict without `pinnedBy` counts as operator-pinned when pinned.
            pinnedBy: by === "operator" || by === "delegation" ? by : body.pinned ? "operator" : null,
            roots: list(body.roots).flatMap((entry) => {
              const item = record(entry);
              const entryRoot = text(item?.root);
              const state = text(item?.state);
              return entryRoot && (state === "active" || state === "parked") ? [{ root: entryRoot, state }] : [];
            }),
          });
        },
      });
    } catch {
      return found[0] ?? null;
    }
    return found[0] ?? null;
  };

  pi.registerCommand("verdict", {
    description: "Runtime verification gate: on, once, off, reset, status, doctor",
    handler: async (args, ctx) => {
      captureLive(ctx);
      const request = String(args || "").trim();
      const command = request.split(/\s+/, 1)[0].toLowerCase() || "status";

      if (command === "off") {
        applyMode("off");
        ctx.ui.setStatus("verdict", "");
        ctx.ui.notify("Verdict: off.", "info");
        return;
      }

      if (command === "on" || command === "once") {
        const families = modelFamilies(ctx.models);

        if (!families.verifier) {
          ctx.ui.notify(
            `Verdict: cannot resolve ${VERIFIER_ROLE}. Add it to modelRoles in ~/.omp/agent/config.yml and install agents/verifier.md.`,
            "info",
          );
          return;
        }

        const folder = request.slice(command.length).trim().replace(/^(["'`])(.*)\1$/, "$2");
        if (folder && (!path.isAbsolute(folder) || path.resolve(folder) === path.parse(path.resolve(folder)).root ||
          !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory())) {
          ctx.ui.notify("Verdict: provide an existing absolute project directory.", "error");
          return;
        }
        const keptRoot = root && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() ? root : null;
        pinned = Boolean(folder) || (keptRoot !== null && pinned);
        pinnedBy = folder ? "operator" : keptRoot !== null && pinned ? pinnedBy : null;
        root = folder ? path.resolve(folder) : (keptRoot ?? defaultRoot(ctx.cwd));
        applyMode(command);
        launchDir = ctx.cwd;
        ownerSession = ctx.sessionManager.getSessionId();
        // Prime at arm time: files already changed are basalized, files changed after
        // the arm (even before the first tool) must enter the first revision.
        primeBase();
        writeState(ctx.cwd, ownerSession);
        ctx.ui.setStatus("verdict", `[verdict:${command}]`);
        ctx.ui.notify(
          `Verdict armed (${command}). ${root ? `Project: ${root}` : "No project fixed yet: discover locally, delegate with a `Project root:` line, or start with an absolute-destination edit."}`,
          "info",
        );
        return;
      }

      if (command === "reset") {
        baseline();
        parkedRoots.clear();
        primeBase();
        if (armed !== "off" && ownerSession) writeState(ctx.cwd, ownerSession);
        ctx.ui.notify("Verdict: revision baseline cleared.", "info");
        return;
      }

      if (command === "doctor") {
        // Read-only diagnostics: works in any mode (including off), spends no `once`,
        // writes no state and never reads the receipt or the model catalog directly.
        const ctxSessionId = ctx.sessionManager.getSessionId();
        if (ownerSession && ctxSessionId !== ownerSession) {
          // Another session owns the binding: never display its root/authors, never
          // probe Maestro under its id, and never mutate that session from here.
          ctx.ui.notify(
            `Verdict doctor: indisponível nesta sessão (${ctxSessionId}). O vínculo ativo do Verdict pertence a outra sessão deste processo. Rode /verdict doctor na sessão que armou o Verdict (após o session_start dela). Nada foi alterado.`,
            "info",
          );
          return;
        }
        const sessionId = ownerSession ?? ctxSessionId;
        const families = modelFamilies(ctx.models);
        const labelOf = (read: () => unknown): string | null => {
          try {
            return modelLabelOf(read());
          } catch {
            return null;
          }
        };
        const mainLabel = labelOf(() => ctx.models.current());
        const verifierLabel = labelOf(() => ctx.models.resolve(VERIFIER_ROLE));
        // Conflict is judged on observed authors of this revision, never on the
        // principal alone: a subagent author of the verifier's family still conflicts.
        const authorLines: string[] = [];
        const conflicts: string[] = [];
        for (const author of distinctAuthors(mutations).filter((id) => id !== "unknown")) {
          let family: string | null = null;
          try {
            const resolved = ctx.models.resolve(author);
            family = resolved ? ctx.models.family(resolved) : null;
          } catch {
            family = null;
          }
          authorLines.push(`${author} (família ${family ?? "<desconhecida>"})`);
          if (family && families.verifier && family === families.verifier) conflicts.push(author);
        }
        const unattributed = mutations.some((mutation) => mutation.model === null);
        let rootValid = false;
        let rootInaccessible = false;
        if (root) {
          try {
            rootValid = fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() === true;
          } catch {
            // Any stat failure (EACCES, invalid path, …): the cause is unknown, so
            // report the root as unavailable without attributing it, and finish.
            rootInaccessible = true;
          }
        }
        const maestro = probeMaestro(sessionId);
        const issues: string[] = [];
        if (!families.verifier) {
          issues.push(
            `@verifier não resolve: adicione verifier em modelRoles no config.yml e instale agents/verifier.md`,
          );
        }
        if (root && rootInaccessible) {
          issues.push(
            `raiz indisponível (falha ao consultar pasta): verifique caminho e acesso de ${root} ou rode /verdict on|once <pasta absoluta existente e acessível>`,
          );
        } else if (root && !rootValid) {
          issues.push(`raiz inválida: rode /verdict on|once <pasta absoluta existente>`);
        }
        if (armed !== "off" && !root) {
          issues.push(
            `sem raiz fixada: fixe com a primeira linha Project root: <pasta> numa task, com /verdict on|once <pasta>, ou com um edit/write absoluto dentro do repositório`,
          );
        }
        if (conflicts.length) {
          issues.push(`conflito autor/verificador (${conflicts.join(", ")}): configure @verifier de outra família`);
        }
        ctx.ui.notify(
          [
            `Verdict doctor:`,
            `mode: ${armed} (sessão ${sessionId})`,
            `raiz: ${
              root
                ? `${root} — ${rootValid ? "válida" : rootInaccessible ? "indisponível (falha ao consultar pasta)" : "INVÁLIDA (não existe ou não é diretório)"}; pinned: ${pinned ? "sim" : "não"}; pinnedBy: ${pinnedBy ?? "null"}`
                : "<não selecionada>"
            }`,
            `modelo principal efetivo: ${mainLabel ?? "<não resolvido>"} (família ${families.author ?? "<desconhecida>"}) — resolução local; não é autenticação nem prova de autoria`,
            `verifier (${VERIFIER_ROLE}): ${verifierLabel ?? "<não resolvido>"} (família ${families.verifier ?? "<desconhecida>"}) — resolução local; não é autenticação`,
            `autores observados: ${authorLines.join(", ") || "<nenhum>"}`,
            `raízes guardadas: ${[...parkedRoots.values()].flatMap((parked) => (parked.root ? [`${parked.root} (parked, mudanças ${parked.mutations.length})`] : [])).join(", ") || "<nenhuma>"}`,
            ...(unattributed ? [`atenção: há mudanças sem autor confirmado nesta revisão`] : []),
            ...(conflicts.length
              ? [
                  `CONFLITO de família: ${conflicts.join(", ")} compartilha a família ${families.verifier} com o verificador configurado; o gate reprovará como não independente. Ação: configure @verifier de outra família que a dos autores observados.`,
                ]
              : []),
            maestro
              ? `maestro: presente nesta sessão (mode ${maestro.mode}, root ${maestro.root ?? "null"}, pinned ${maestro.pinned ? "sim" : "não"})`
              : `maestro: indisponível/incompatível nesta sessão (parceiro opcional; o Verdict funciona sem ele). Ação, se quiser a comunicação: instale/ative a extensão omp-maestro na mesma sessão e rode /verdict doctor de novo.`,
            `prontidão: ${
              issues.length
                ? `pendências — ${issues.join("; ")}`
                : armed === "off"
                  ? "pronto para armar com /verdict on|once"
                  : "pronto"
            }`,
          ].join("\n"),
          "info",
        );
        return;
      }

      if (command !== "status") {
        ctx.ui.notify(`Verdict: unknown argument "${command}". Use on, once, off, reset, status, or doctor.`, "info");
        return;
      }

      if (ownerSession) refreshBlockBudget(ownerSession);
      const gate = armed === "off" ? null : evaluate(ctx, ownerSession ?? "");
      const remembered = rememberedIfValid();
      const statusAuthors = mutations.length ? distinctAuthors(mutations) : (remembered?.authors ?? []);
      ctx.ui.notify(
        [
          `Verdict: ${armed}`,
          `project: ${root ?? "<not selected>"}`,
          `pinnedBy: ${pinnedBy ?? "<none>"}`,
          `parked roots: ${[...parkedRoots.values()].flatMap((parked) => (parked.root ? [`${parked.root} (parked, changes ${parked.mutations.length})`] : [])).join(", ") || "<none>"}`,
          `revision: ${mutations.length === 0 ? "<clean>" : revisionFor(ownerSession ?? "")}`,
          `changes: ${mutations.length}`,
          `authors: ${statusAuthors.join(", ") || "<none>"}`,
          `candidates: ${candidateUnknown ? "<unidentified emitter>" : [...candidateModels].join(", ") || "<none>"}`,
          `verifier: ${verifierModel ?? "<not observed>"}`,
          `blocks: ${blocks}/${MAX_BLOCKS}`,
          `outcome: ${outcome}`,
          `gate: ${gate ? (gate.ok ? "satisfied" : gate.code) : "inactive"}`,
          ...(ownerSession && mutations.length && authenticTechnicalFailure(ownerSession)
            ? [`technicalFailure: yes`]
            : []),
          `reviewer: ${receiptReviewer ?? "<none>"}`,
          `independent: ${receiptReviewer === "verifier" ? "yes" : receiptReviewer === "main" && observedReceipt?.model && fallbackIndependent ? "yes" : "no"}`,
          ...(remembered
            ? [
                `remembered: verified ${remembered.revision} (reviewer: ${remembered.reviewer}, independent: ${remembered.independent ? "yes" : "no"})`,
              ]
            : []),
        ].join("\n"),
        "info",
      );
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      captureLive(ctx);
      if (armed === "off") {
        // Disarmed means no observation and no state file — except tracking `task`
        // spawns, so a subagent write can still void a remembered approval.
        if (
          ctx.agent?.kind !== "sub" &&
          ctx.sessionManager.getSessionId() === ownerSession &&
          String(event.toolName ?? "") === "task"
        ) {
          trackTaskParent(String(event.toolCallId ?? ""));
        }
        return;
      }

      const sessionId = ctx.sessionManager.getSessionId();
      if (ctx.agent?.kind === "sub" || sessionId !== ownerSession) return;
      const tool = String(event.toolName ?? "");
      // Innocent queries never need a root, in any folder, armed or not.
      if (READONLY_TOOLS[tool] === true && tool !== "task") return;
      if (tool === "task") {
        const refused = resolveTaskRoot(event.input, ctx.cwd, sessionId);
        if (refused) return refused;
      }
      if (MUTATING_TOOLS[tool] === true) {
        const refused = resolveToolRoot(tool, event.input, ctx.cwd, sessionId);
        if (refused) return refused;
      }
      if (treeSnapshot === null) primeBase();
      if (MUTATING_TOOLS[tool] === true) onsetCheck(tool, event.input, String(event.toolCallId ?? ""));
      if (tool === "task") trackTaskParent(event.toolCallId);
      if (tool === "task" && mentionsVerifier(event.input)) {
        if (verifierSpawnCount(event.input) > 1) {
          return {
            block: true,
            reason: "Verdict: one verifier per revision. Spawn a single verifier task and retry.",
          };
        }
        const scanned = collect(ctx.cwd, sessionId);
        // Unattributed changes are reviewed like any other: the candidates recorded in
        // the state file are leads for the verifier, never confirmed authors, and the
        // gate settles them unverified instead of questioning the operator.
        if (!writeState(ctx.cwd, sessionId)) {
          return { block: true, reason: "Verdict could not publish its state file; verification cannot start." };
        }
        if (authenticTechnicalFailure(sessionId, scanned)) failureRevision = revisionFor(sessionId);
        verifierModel = null;
        observedReceipt = null;
        receiptReviewer = null;
        fallbackReview = null;
        fallbackIndependent = false;
        acceptedFallbackRevision = null;
        // The collect scan at spawn is the photograph the receipt will approve;
        // state writes after it land under the receipt prefix, which stamps ignore.
        reviewedStamps = scanned ?? treeSnapshot;
        reviewAttemptedRevision = revisionFor(sessionId);
        latestVerifierParent = text(event.toolCallId);
        lastVerifierAt = Date.now();
        const input = record(event.input);
        const bind = (item: unknown) => {
          const task = record(item);
          if (!task || task.agent !== VERIFIER_AGENT) return item;
          const tag = binding(ctx.cwd, sessionId);
          // A stepped item rejects a sibling `task` field; the binding rides its last step instead.
          if (Array.isArray(task.steps) && task.steps.length) {
            const last = task.steps[task.steps.length - 1];
            if (typeof last !== "string") return item;
            return { ...task, steps: [...task.steps.slice(0, -1), `${last}\n${tag}`] };
          }
          const taskText = text(task.task);
          return taskText === undefined ? item : { ...task, task: `${taskText}\n${tag}` };
        };
        return { input: Array.isArray(input?.tasks) ? { ...input, tasks: input.tasks.map(bind) } : bind(input) };
      }
      if (MUTATING_TOOLS[tool] !== true) {
        if (!root || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
          return { block: true, reason: NO_ROOT_GUIDE };
        }
        return;
      }

      const targeted = extractMutationPaths(tool, event.input);
      // Only the verifier writes the receipt. In the owning session, refuse instead of
      // letting the author edit or delete the artifact it is being judged by — except
      // the main-session fallback write after a provider failure, bound to this revision.
      if (targeted.some(isReceiptPath)) {
        const receiptTarget = path.join(sessionDir(launchDir, sessionId), RECEIPT_FILE);
        const mainFallback =
          tool === "write" &&
          targeted.length === 1 &&
          fallbackReview !== null &&
          fallbackReview.revision === revisionFor(sessionId) &&
          samePath(receiptTarget, path.resolve(launchDir, targeted[0]));
        if (!mainFallback) {
          return { block: true, reason: `${RECEIPT_DIR}/ is written by the ${VERIFIER_AGENT} subagent, not by this session` };
        }
        // Unattributed changes can never settle verified, so a fallback acceptance
        // here would be theater: refuse before any dialog, whatever the families.
        if (mutations.some((mutation) => mutation.model === null)) {
          return {
            block: true,
            reason:
              "Verdict: this revision has unattributed changes, so no main-session review can settle it as verified. The fallback receipt would be useless; receipt write blocked before any acceptance dialog. Let the turn settle unverified after the verifier attempt.",
          };
        }
        const reviewerId = text(event.toolCallId) ? mainCalls.get(text(event.toolCallId) as string) : undefined;
        if (!reviewerId) {
          return {
            block: true,
            reason:
              "Verdict: main-session reviewer identity was not observed for this receipt write (no correlated message_end model). Receipt write blocked.",
          };
        }
        const needsAccept = fallbackNeedsAccept(ctx, event.toolCallId);
        if (needsAccept) {
          if (!ctx.hasUI) {
            return {
              block: true,
              reason:
                "Verdict: the verifier is unavailable, but a main-session review would not be independent and there is no UI to accept it. Receipt write blocked.",
            };
          }
          const accepted = await ctx.ui.confirm(
            "Verdict: revisão não independente",
            "O verifier falhou por erro de provedor. Gravar o receipt nesta sessão revisa o trabalho sem independência (mesma família ou autor entre os revisores). Aceitar só para esta revisão?",
          );
          if (!accepted) {
            return { block: true, reason: "Verdict: main-session review declined by the operator. Receipt write blocked." };
          }
        }
        fallbackIndependent = !needsAccept;
        acceptedFallbackRevision = revisionFor(sessionId);
      }
      // No fixed root: launch-folder notes and device targets pass unobserved; any
      // other destination must fix a root first (see resolveToolRoot).
      if (!root || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
        const files = targeted.filter((target) => target !== "<unknown>");
        const escapesLaunch =
          targeted.includes("<unknown>") ||
          (files.length > 0 && !files.every((target) => insideDir(launchDir, path.resolve(launchDir, target))));
        if (escapesLaunch) return { block: true, reason: NO_ROOT_GUIDE };
        return;
      }
    } catch (error) {
      pi.logger.warn("[verdict] mutation observation failed", error);
      return { block: true, reason: "Verdict could not observe this call. Check the selected project directory." };
    }
  });

  type ParkedPending = { root: string; paths: string[]; terminal: boolean; missing: boolean };

  /**
   * An approved, unpending root whose folder vanished exits tracking silently — but
   * only when no other tracked root contains it: with an enclosing tracked root the
   * deletion is that root's unreviewed alteration and settles as missing instead.
   */
  const vanishedApprovedClean = (cycle: RootCycle, selfKey: string): boolean =>
    cycle.mutations.length === 0 &&
    cycle.rememberedApproval !== null &&
    !!cycle.root &&
    fs.statSync(cycle.root, { throwIfNoEntry: false })?.isDirectory() !== true &&
    !trackedRootList().some((other) => !samePath(other, cycle.root as string) && insideDir(other, cycle.root as string));

  /**
   * Parked roots whose changes are not approved: swap each in, collect its disk and
   * evaluate its own receipt/remembered approval, then restore the active cycle.
   * A clean parked root (no mutations, approval still matching disk) is not pending.
   * The active cycle joins the parked map for the sweep so scans/ownership see every
   * tracked root; each cycle's mutations stay its own — ownership (innermost tracked
   * root) alone decides which cycle a file's changes belong to. A revision with
   * unattributed changes whose single review was already asked/attempted is terminal;
   * a root whose folder no longer exists is missing. Both settle without asking the
   * model to return, unless a revisable pending root also blocks (handled at stop).
   */
  const parkedPendingRoots = (ctx: { cwd: string; models: ModelFacade }, sessionId: string): ParkedPending[] => {
    if (!parkedRoots.size) return [];
    const active = captureCycle();
    const pending: ParkedPending[] = [];
    const restoreActive = parkActiveForSwap(active);
    try {
      for (const [key, parked] of [...parkedRoots]) {
        if (active.root && samePath(parked.root ?? "", active.root)) continue;
        applyCycle(parked);
        const parkedRoot = parked.root;
        const missing = !parkedRoot || fs.statSync(parkedRoot, { throwIfNoEntry: false })?.isDirectory() !== true;
        if (missing) {
          if (parkedRoot && vanishedApprovedClean(parked, key)) {
            parkedRoots.delete(key);
            continue;
          }
          const hadFiles = treeSnapshot !== null && treeSnapshot.size > 0;
          if ((mutations.length || hadFiles) && parkedRoot) pending.push({ root: parkedRoot, paths: [], terminal: false, missing: true });
          continue;
        }
        collect(ctx.cwd, sessionId);
        const roots = trackedRootList();
        const effective = mutations.filter((mutation) => {
          const owner = ownerRootFor(path.resolve(parkedRoot as string, mutation.path), roots);
          return !owner || samePath(owner, parkedRoot as string);
        });
        let approved: boolean;
        if (mutations.length === 0) {
          approved = rememberedIfValid() !== null;
        } else {
          approved = effective.length === 0 || evaluate(ctx, sessionId).ok;
        }
        const terminal = !approved && effective.some((mutation) => mutation.model === null) && reviewAttempted();
        const paths = [...new Set(effective.map((mutation) => mutation.path))];
        parkedRoots.set(key, captureCycle());
        if (!approved && effective.length > 0) pending.push({ root: parkedRoot as string, paths, terminal, missing: false });
      }
    } finally {
      restoreActive();
      applyCycle(active);
      if (ownerSession) writeState(ctx.cwd, sessionId);
    }
    return pending;
  };

  /**
   * Promote each parked root approved by its own receipt to a remembered approval,
   * exactly as the active root is promoted at an approving stop (review photograph,
   * accumulated paths, mutations cleared, this stop's scan as the new base), so a
   * later per-root query revalidates by disk instead of replaying the receipt —
   * including after a `once` disarm. Call only once the combined stop approves.
   */
  const promoteApprovedParked = (ctx: { cwd: string; models: ModelFacade }, sessionId: string): void => {
    if (!parkedRoots.size) return;
    const active = captureCycle();
    const restoreActive = parkActiveForSwap(active);
    try {
      for (const [key, parked] of [...parkedRoots]) {
        if (active.root && samePath(parked.root ?? "", active.root)) continue;
        if (vanishedApprovedClean(parked, key)) {
          parkedRoots.delete(key);
          continue;
        }
        applyCycle(parked);
        if (parked.root && fs.statSync(parked.root, { throwIfNoEntry: false })?.isDirectory() !== true) {
          parkedRoots.set(key, captureCycle());
          continue;
        }
        const scannedParked = collect(ctx.cwd, sessionId);
        if (mutations.length === 0 || !evaluate(ctx, sessionId).ok) {
          parkedRoots.set(key, captureCycle());
          continue;
        }
        const approvedRoot = root;
        const approvedRevision = revisionFor(sessionId);
        const approvedAuthors = distinctAuthors(mutations).filter((author) => author !== "unknown");
        const approvedChanges = mutations.length;
        const approvedVerifier = verifierModel;
        const approvedReviewed = reviewedStamps;
        const approvedReviewer: "verifier" | "main" = receiptReviewer ?? "verifier";
        const approvedIndependent = approvedReviewer === "verifier" ? true : fallbackIndependent;
        const approvedPaths =
          approvedRoot && approvedReviewed
            ? mergedApprovalPaths(accumulatedApproval, mutations.map((mutation) => mutation.path), approvedReviewed, approvedRoot)
            : null;
        baseline();
        rememberedApproval =
          approvedRoot && approvedReviewed
            ? {
                revision: approvedRevision,
                root: approvedRoot,
                changes: approvedChanges,
                authors: approvedAuthors,
                verifier: approvedVerifier,
                scan: approvedReviewed,
                reviewer: approvedReviewer,
                independent: approvedIndependent,
              }
            : null;
        accumulatedApproval = approvedPaths && approvedRoot ? { root: approvedRoot, entries: approvedPaths } : null;
        treeSnapshot = scannedParked;
        parkedRoots.set(key, captureCycle());
      }
    } finally {
      restoreActive();
      applyCycle(active);
      if (ownerSession) writeState(ctx.cwd, sessionId);
    }
  };

  const parkedBlockReason = (pending: ParkedPending[]): string =>
    [
      `Verdict: the combined work is not verified: parked project root(s) still hold unapproved changes (${pending.map((entry) => entry.root).join(", ")}).`,
      ...pending.map((entry) =>
        entry.missing
          ? `- ${entry.root}: missing (folder no longer exists on disk)`
          : `- ${entry.root}: ${entry.paths.join(", ") || "pending changes"}`,
      ),
      `Switch back to each cited root that still exists (a \`Project root: <absolute dir>\` first line or an absolute-destination edit inside it), settle that revision there, and only then finish. Never claim the parked work verified.`,
    ].join("\n");

  pi.on("session_stop", async (_event, ctx) => {
    try {
      captureLive(ctx);
      if (armed === "off") return;

      const sessionId = ctx.sessionManager.getSessionId();
      if (sessionId !== ownerSession) return;
      const scanned = collect(ctx.cwd, sessionId) ?? (root ? scanOwned(root) : null);
      refreshBlockBudget(sessionId);
      // The snapshot deliberately survives the stop: writes landing afterwards (background
      // subagent, manual edit between turns) must enter the next revision, not be basalized
      // by the next scan prime. Only a new baseline re-primes it.
      const running = ctx.getAsyncJobSnapshot?.()?.running ?? [];
      if (running.length) {
        if (blocks >= MAX_BLOCKS) {
          outcome = "unverified:background-running";
          return;
        }
        blocks += 1;
        outcome = "blocked:background-running";
        const ids = running
          .map((job) => {
            const entry = record(job);
            return text(entry?.id) ?? "job";
          })
          .join(", ");
        return {
          decision: "block" as const,
          reason: `Verdict: background work is still running (${ids}). Wait for it to finish before ending the turn.\n${binding(ctx.cwd, sessionId)}`,
        };
      }

      // A vanished active root cannot be returned to: settle unverified citing it
      // and every parked pending root, instead of asking for a review of a folder
      // that no longer exists or hiding a revisable parked root behind it.
      if (root && mutations.length && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
        const pending = parkedPendingRoots(ctx, sessionId);
        outcome =
          `unverified:missing-root:${root}` +
          (pending.length ? `;parked-pending:${pending.map((entry) => entry.root).join(",")}` : "");
        return;
      }

      if (mutations.length === 0) {
        const pending = parkedPendingRoots(ctx, sessionId);
        if (pending.length) {
          // Terminal/missing parked roots settle directly only when every pending
          // root is beyond asking; a revisable one still blocks, citing all of them.
          if (pending.every((entry) => entry.terminal || entry.missing)) {
            const first = pending[0];
            outcome = first.missing ? `unverified:missing-root:${first.root}` : `unverified:parked-pending:${first.root}`;
            return;
          }
          if (blocks >= MAX_BLOCKS) {
            outcome = "unverified:parked-pending";
            return;
          }
          blocks += 1;
          outcome = "blocked:parked-pending";
          return { decision: "block" as const, reason: parkedBlockReason(pending) };
        }
        // `once` stays armed until it has verified something. Disarming on an idle turn meant
        // arming and then talking silently turned the gate off before the first edit.
        outcome = "clean";
        blocks = 0;
        blocksRevision = revisionFor(sessionId);
        return;
      }

      const gate = evaluate(ctx, sessionId);
      if (gate.ok) {
        const pending = parkedPendingRoots(ctx, sessionId);
        if (pending.length) {
          if (pending.every((entry) => entry.terminal || entry.missing)) {
            const first = pending[0];
            outcome = first.missing ? `unverified:missing-root:${first.root}` : `unverified:parked-pending:${first.root}`;
            return;
          }
          if (blocks >= MAX_BLOCKS) {
            outcome = "unverified:parked-pending";
            return;
          }
          blocks += 1;
          outcome = "blocked:parked-pending";
          return { decision: "block" as const, reason: parkedBlockReason(pending) };
        }
        promoteApprovedParked(ctx, sessionId);
        outcome = "verified";
        const approvedRoot = root;
        const approvedRevision = revisionFor(sessionId);
        const approvedAuthors = distinctAuthors(mutations).filter((author) => author !== "unknown");
        const approvedChanges = mutations.length;
        const approvedVerifier = verifierModel;
        const approvedReviewed = reviewedStamps;
        const approvedReviewer: "verifier" | "main" = receiptReviewer ?? "verifier";
        const approvedIndependent = approvedReviewer === "verifier" ? true : fallbackIndependent;
        const approvedPaths =
          approvedRoot && approvedReviewed
            ? mergedApprovalPaths(
                accumulatedApproval,
                mutations.map((mutation) => mutation.path),
                approvedReviewed,
                approvedRoot,
              )
            : null;
        // The budget belongs to one unverified revision, not to the session's lifetime.
        // Without this the gate silently stopped enforcing after two blocks ever.
        if (armed === "once") applyMode("off", false);
        else baseline();
        // Set after the reset above, which clears it: the approval outlives the once-disarm
        // and the on-rebase until a project file changes, a reset, a re-arm or a new session.
        // It stores the reviewed photograph itself, never a fresh capture: a write in any
        // instant after the review started differs from it and drops the approval.
        rememberedApproval =
          approvedRoot && approvedReviewed
            ? {
                revision: approvedRevision,
                root: approvedRoot,
                changes: approvedChanges,
                authors: approvedAuthors,
                verifier: approvedVerifier,
                scan: approvedReviewed,
                reviewer: approvedReviewer,
                independent: approvedIndependent,
              }
            : null;
        accumulatedApproval = approvedPaths && approvedRoot ? { root: approvedRoot, entries: approvedPaths } : null;
        // The new base is this stop's one scan, already compared against the photograph.
        treeSnapshot = scanned;
        return;
      }
      // Unattributed changes can be reviewed but never verified. The turn makes room
      // for exactly one normal review of the revision; once that attempt happened (or
      // the verifier is unavailable), it settles unverified without insisting again.
      // The revision and its candidates persist across turns: the model resumes next
      // turn without being asked, and only reset/re-arm re-baselines them away.
      if (gate.code === "unknown-author") {
        // The one normal review is per baseline, not per revision hash: the verifier's
        // own shell work moves the revision after spawning, and that still counts.
        // Registering the request itself (not only a spawn) means a second stop on the
        // same revision settles unverified instead of asking again within budget.
        if (!reviewAttempted() && blocks < MAX_BLOCKS) {
          reviewRequestedRevision = revisionFor(sessionId);
          blocks += 1;
          outcome = "blocked:unknown-author";
          return {
            decision: "block" as const,
            reason: [
              `The current revision is not verified (${gate.detail}).`,
              `This revision has unattributed changes, so it can never settle as verified — but it still gets one normal review: spawn the ${VERIFIER_AGENT} subagent once to inspect and test it, with real checks named in the receipt. After that review (or if the verifier is unavailable), the turn settles as unverified; do not keep requesting reviews for the same authorship gap, and never claim a review that ran no checks.`,
              binding(ctx.cwd, sessionId),
              `Leave that directory alone yourself, then summarize and finish the turn.`,
            ].join("\n"),
          };
        }
        outcome = "unverified:unknown-author";
        return;
      }
      if (blocks >= MAX_BLOCKS) {
        outcome = `unverified:${gate.code}`;
        return;
      }

      blocks += 1;
      outcome = `blocked:${gate.code}`;
      const fallbackActive = fallbackReview !== null && fallbackReview.revision === revisionFor(sessionId);
      return {
        decision: "block" as const,
        reason: [
          `The current revision is not verified (${gate.detail}).`,
          fallbackActive
            ? `The ${VERIFIER_AGENT} could not run (provider failure). Verify this revision yourself: read the state at ${sessionLabel(ctx.cwd, sessionId, STATE_FILE)}, inspect its paths, run the real checks, then write the receipt to ${sessionLabel(ctx.cwd, sessionId, RECEIPT_FILE)} with write.`
            : `Spawn the ${VERIFIER_AGENT} subagent with the goal of this change.`,
          binding(ctx.cwd, sessionId),
          fallbackActive
            ? `Touch nothing else under ${RECEIPT_DIR}/ beyond the receipt itself, then summarize and finish the turn.`
            : `Leave that directory alone yourself, then summarize and finish the turn.`,
        ].join("\n"),
      };
    } catch (error) {
      pi.logger.warn("[verdict] gate evaluation failed", error);
      // A failed evaluation must not settle the turn as verified; the same budget bounds the loop.
      if (armed === "off") return;
      if (blocks >= MAX_BLOCKS) {
        outcome = "unverified:gate-error";
        return;
      }
      blocks += 1;
      outcome = "blocked:gate-error";
      return {
        decision: "block" as const,
        reason: "Verdict gate evaluation failed; this turn cannot settle as verified. Fix the project directory, then retry or reset.",
      };
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      subInstance = ctx.agent?.kind === "sub";
      if (subInstance) return;
      ownerSession = ctx.sessionManager.getSessionId();
      captureLive(ctx);
      baseline();
      parkedRoots.clear();
      armed = "off";
      outcome = "none";
      root = null;
      pinned = false;
      pinnedBy = null;
      launchDir = ctx.cwd;
      const branch = ctx.sessionManager.getBranch();
      for (let index = branch.length - 1; index >= 0; index -= 1) {
        const entry = record(branch[index]);
        if (!entry || text(entry.type) !== "custom" || text(entry.customType) !== ENTRY_TYPE) continue;
        const data = record(entry.data);
        const mode = text(data?.mode);
        root = text(data?.root) ?? defaultRoot(ctx.cwd);
        pinned = data?.pinned === true;
        const restoredBy = text(data?.pinnedBy);
        pinnedBy = restoredBy === "operator" || restoredBy === "delegation" ? restoredBy : pinned ? "operator" : null;
        if (mode === "on" || mode === "once" || mode === "off") armed = mode;
        break;
      }
      primeBase();
      ctx.ui.setStatus("verdict", armed === "off" ? "" : `[verdict:${armed}]`);
      if (armed !== "off") ctx.ui.notify(`Verdict restored: ${armed}.`, "info");
    } catch (error) {
      pi.logger.warn("[verdict] restore failed", error);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent?.kind === "sub") return;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      if (ownerSession && ownerSession !== sessionId) return;
      captureLive(ctx);
      if (armed === "off") return;
      const hasRoot = Boolean(root && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory());
      // Prompt paths are candidates to offer the coordinator, never an automatic
      // selection: a casual mention must not silently move the root.
      const candidates = hasRoot
        ? []
        : projectRoots(event.prompt ?? "").filter((dir) => path.relative(ctx.cwd, dir) || defaultRoot(ctx.cwd));
      const protocol = [
        `VERDICT GATE ACTIVE (${armed}).`,
        `A turn that changed files may not finish until the change is independently verified:`,
        `1. Spawn the ${VERIFIER_AGENT} subagent with the goal of the change.`,
        hasRoot
          ? binding(ctx.cwd, sessionId)
          : `No project root is fixed yet. Never ask the user for a folder: discover the project with read-only tools (read, grep, glob, find), reading the vault freely, then fix the root as described below.`,
        ...(candidates.length
          ? [
              `Existing directories named in this prompt (candidates only, never auto-selected): ${candidates.join(", ")}. If one of them is the project, bind it with that \`Project root:\` line (choose exactly one; never guess between several).`,
            ]
          : []),
        `When delegating with task, put \`Project root: <absolute existing dir>\` as the very first line of each executor's task (one root per round). A delegation or absolute destination naming another root parks the current root's full cycle and activates the other (restoring its parked cycle when it returns), unless the operator pinned the root with /verdict on|once <folder> or a subagent/job is still running; a batch call names one root only. The Verdict recognizes that line in this session's own tool calls and pins the root with a fresh baseline before the executor runs — no folder from the user, and no other path in the text, is trusted as a destination. A first edit/write to an absolute destination inside a repository also fixes the root.`,
        `Changes with no observed author still get one normal ${VERIFIER_AGENT} review like any other change; authorship stays unconfirmed, so after that single attempt the turn settles unverified — never request repeated reviews for the same gap, and never claim a review that ran no checks.`,
        `If the ${VERIFIER_AGENT} fails with a usage limit or unavailable provider, verify this revision yourself and write only the receipt with write; otherwise never write, edit, or delete anything under ${RECEIPT_DIR}/ in this session.`,
        `3. Then summarize and finish.`,
      ].join("\n");
      const incoming: unknown = event?.systemPrompt;
      const promptBlocks = Array.isArray(incoming)
        ? incoming.filter((block): block is string => typeof block === "string")
        : typeof incoming === "string" && incoming
          ? [incoming]
          : [];
      return { systemPrompt: [...promptBlocks, protocol] };
    } catch (error) {
      pi.logger.warn("[verdict] protocol injection failed", error);
      return;
    }
  });
}
