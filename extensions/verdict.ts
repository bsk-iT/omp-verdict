import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { projectRoots } from "./lib/project";
import { READONLY_TOOLS, observeSubagents } from "./lib/authorship";

const ENTRY_TYPE = "bsk.verdict";
const QUERY_CHANNEL = "verdict:query";
const RECEIPT_DIR = path.join(".omp", "verdict");
const SESSIONS_DIR = "sessions";
const RECEIPT_FILE = "receipt.json";
const STATE_FILE = "current.json";
const VERIFIER_AGENT = "verifier";
const VERIFIER_ROLE = "@verifier";
const MAX_BLOCKS = 2;
const MUTATING_TOOLS: Record<string, true> = { edit: true, write: true, apply_patch: true };
/** Labels of the unattributed-authorship dialog; `select` resolves to the chosen label or `undefined` on cancel. */
export const UNKNOWN_AUTHOR_LABELS = {
  human: "Fui eu",
  agent: "Foi um agente desta sessão",
  cancel: "Não sei / cancelar",
} as const;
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
export function scanTree(root: string): StampScan {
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
        if (!isWalkIgnored(name)) walk(path.join(dir, name), relative);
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

/** Whether any live file's full stamp differs; the gate's own artifacts never count. */
export function stampChanged(before: StampScan, after: StampScan): boolean {
  for (const [key, stamp] of after) {
    if (pathKey(stamp.name).startsWith(RECEIPT_PREFIX)) continue;
    const previous = before.get(key);
    if (!previous || !sameStamp(previous, stamp)) return true;
  }
  for (const [key, stamp] of before) {
    if (!after.has(key) && !pathKey(stamp.name).startsWith(RECEIPT_PREFIX)) return true;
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
};

export type VerdictQueryPayload = {
  version: 1;
  sessionId: string;
  respond: (status: VerdictQueryResponse) => void;
};

export type Mutation = { seq: number; tool: string; path: string };
type Contribution = Mutation & { model: string | null; fromScan?: boolean; agentAssigned?: boolean };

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
  const declinedKeys = new Set<string>();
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
  /** Call-start sequence per pending mutating call, for provisional replacement rules. */
  const onsetByCall = new Map<string, number>();
  let root: string | null = null;
  let suggested: string[] = [];
  let pinned = false;
  let ambiguous = false;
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

  /**
   * Candidate authors for the agent answer, or null when it must not be offered: no
   * candidate, an unidentified capable emitter, or an unknown recorded inside the
   * verifier's capable window — that change may be the verifier's own shell work.
   * Unknowns recorded after the window closed (verifier terminated, scan done) are
   * other agents' work again and keep the agent answer.
   */
  const agentCandidates = (unknown: readonly Contribution[]): string[] | null => {
    if (candidateUnknown) return null;
    if (
      verifierWindow &&
      unknown.some(
        (item) =>
          item.seq > verifierWindow.start && (verifierWindow.end === null || item.seq <= verifierWindow.end),
      )
    ) {
      return null;
    }
    return candidateModels.size ? [...candidateModels] : null;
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

  /** Whether a write landed inside the approved root, ignoring the gate's own artifacts. */
  const dropsRemembered = (tool: string, input: unknown): boolean => {
    if (!rememberedApproval) return false;
    const approved = rememberedApproval;
    return extractMutationPaths(tool, input).some((target) => {
      if (target === "<unknown>" || isReceiptPath(target)) return false;
      const relative = relativeTo(approved.root, path.resolve(launchDir, target));
      // `.git` is ignored by the scan, so a tool write there must not count either.
      const key = pathKey(relative);
      return (
        relative !== ".." &&
        !relative.startsWith("../") &&
        !path.isAbsolute(relative) &&
        key !== ".git" &&
        !key.startsWith(".git/")
      );
    });
  };

  /** The remembered approval, dropped as soon as any project file differs from its scan. */
  const rememberedIfValid = (): RememberedApproval | null => {
    if (!rememberedApproval) return null;
    if (root && !samePath(root, rememberedApproval.root)) {
      rememberedApproval = null;
      accumulatedApproval = null;
      return null;
    }
    if (stampChanged(rememberedApproval.scan, scanTree(rememberedApproval.root))) {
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
      armed !== "off" && root && fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() ? scanTree(root) : null;
  };

  const baseline = (): void => {
    mutations = [];
    verifierModel = null;
    observedReceipt = null;
    declinedKeys.clear();
    mainCalls.clear();
    candidateModels.clear();
    candidateUnknown = false;
    verifierWindow = null;
    observers.clear();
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
    rememberedApproval = null;
    accumulatedApproval = null;
  };

  const applyMode = (mode: Armed): void => {
    armed = mode;
    baseline();
    outcome = mode === "off" ? "none" : "armed";
    pi.appendEntry(ENTRY_TYPE, { mode, root, pinned });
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

  const observeWrite = (
    tool: string,
    input: unknown,
    model: string | null,
    verifier: boolean,
    parentCallId: string | null,
    callId: string | null,
  ): void => {
    const onsetSeq = callId ? onsetByCall.get(callId) : undefined;
    if (callId) onsetByCall.delete(callId);
    if (armed === "off") {
      // Disarmed observation exists only to void a remembered approval on a write the
      // tree scan may never see (ignored directories such as dist).
      if (dropsRemembered(tool, input)) rememberedApproval = null;
      return;
    }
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
      return;
    }
    // Any other observed write to a receipt path forges or replaces the artifact; void the observed one.
    if (targets.some(isReceiptPath)) clearObservedReceipt();
    const project = root;
    const touched = targets
      .filter((target) => target !== "<unknown>" && !isReceiptPath(target))
      .map((target) => relativeTo(project, path.resolve(launchDir, target)))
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
        if (entry.fromScan === true && entry.seq > (onsetSeq ?? -1) && pathKey(entry.path) === pathKey(file) &&
            (entry.model === null || entry.model === "human" || entry.agentAssigned === true)) {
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
          entry.agentAssigned = false;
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
   * Point the snapshot entry for one observed write at the file's current stamp (or drop
   * it when the write removed the file): the next scan then matches exactly this write,
   * and any later drift is a new, unattributed change. Null snapshot stays null.
   */
  const refreshSnapshot = (file: string): void => {
    if (!treeSnapshot || !root) return;
    // Ignored directories never enter a scan: refreshing one would phantom-delete next scan.
    if (file.split("/").some(isWalkIgnored)) return;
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
  const onsetCheck = (tool: string, input: unknown, callId: string): void => {
    seq += 1;
    const onsetSeq = seq;
    if (callId) onsetByCall.set(callId, onsetSeq);
    if (armed === "off" || !root || !ownerSession || !treeSnapshot) return;
    const project = root;
    const files = extractMutationPaths(tool, input)
      .filter((target) => target !== "<unknown>" && !isReceiptPath(target))
      .map((target) => relativeTo(project, path.resolve(launchDir, target)))
      .filter(
        (file) =>
          file !== ".." &&
          !file.startsWith("../") &&
          !path.isAbsolute(file) &&
          pathKey(file) !== ".git" &&
          !pathKey(file).startsWith(".git/") &&
          scanVisible(file),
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

  /** A same-family or author-as-reviewer main review needs Bruno's acceptance for this revision. */
  const fallbackNeedsAccept = (ctx: { models: ModelFacade }, callId: unknown): boolean => {
    try {
      const reviewerId = text(callId) ? mainCalls.get(text(callId) as string) : undefined;
      if (!reviewerId) return true;
      const reviewer = ctx.models.resolve(reviewerId);
      const reviewerFamily = reviewer ? ctx.models.family(reviewer) : null;
      if (!reviewerFamily) return true;
      for (const mutation of mutations) {
        if (mutation.model === "human") continue;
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
      if (!event.isError && dropsRemembered(event.toolName, event.input)) rememberedApproval = null;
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
    const after = scanTree(root);
    // A provisional the onset check already recorded for this diff is not duplicated.
    const escaped = escapedPaths(before, after).filter(
      (file) => !mutations.some((m) => m.fromScan === true && m.model === null && pathKey(m.path) === pathKey(file)),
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

  const evaluate = (ctx: { cwd: string; models: ModelFacade }, sessionId: string): GateResult => {
    const authors = new Set(mutations.map((mutation) => mutation.model));
    if (authors.has(null)) {
      return { ok: false, code: "unknown-author", detail: "unattributed changes require confirmation from the user" };
    }
    // The receipt on disk is never read here: only the content captured on the verifier's
    // own write can approve, so rewriting the file afterwards cannot forge a pass.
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
        if (id === "human") continue;
        const model = id && ctx.models.resolve(id);
        const result = applyFamilyVeto(gate, { author: model ? ctx.models.family(model) : null, verifier });
        if (!result.ok) return result;
      }
      return gate;
    } catch {
      return { ok: false, code: "unknown-family", detail: "could not resolve the observed models" };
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
      if (!scanned && root) scanned = scanTree(root);
    }
    let approved: RememberedApproval | null = null;
    if (rememberedApproval) {
      const prev = rememberedApproval;
      if (root && !samePath(root, prev.root)) {
        rememberedApproval = null;
        accumulatedApproval = null;
      } else {
        scanned ??= scanTree(prev.root);
        if (stampChanged(prev.scan, scanned)) {
          rememberedApproval = null;
          // Accumulated paths stay: their own stamps decide at the next query or approval.
          // No snapshot hand-off needed: the approved base was seeded at approval, so
          // collect above already recorded any mtime change as unattributed.
        } else {
          approved = prev;
        }
      }
    }
    if (armed === "off" && !approved) return respondWith("off", "verdict is off and no approval is remembered");
    if (!root || ambiguous) {
      return respondWith("needs-project", !root ? "no project root selected" : "project root is ambiguous");
    }
    const running = liveRunningJobs();
    if (running.length) {
      const ids = running.map((job) => text(record(job)?.id) ?? "job").join(", ");
      if (blocks >= MAX_BLOCKS) {
        return respondWith("unverified", `background work still running (${ids}); block budget exhausted`);
      }
      return respondWith("pending", `background work still running (${ids})`);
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
      return respondWith("verified", `verified revision ${revisionFor(sessionId)}`, {
        paths: [
          ...mergedApprovalPaths(accumulatedApproval, mutations.map((mutation) => mutation.path), scanned, root).values(),
        ].map((entry) => entry.path),
      });
    }
    if (blocks >= MAX_BLOCKS) return respondWith("unverified", gate.detail);
    return respondWith(
      "pending",
      fallbackReview
        ? `${gate.detail}; verifier unavailable: main session may verify and write the receipt`
        : gate.detail,
    );
  };

  // Synchronous by construction: the bus runs sync listeners before emit returns, and a
  // listener throw is contained by the bus, so this handler answers or stays silent, never throws.
  pi.events.on(QUERY_CHANNEL, (data: unknown) => {
    const payload = record(data);
    const sessionId = text(payload?.sessionId);
    if (!payload || payload.version !== 1 || !sessionId || typeof payload.respond !== "function") return;
    if (subInstance || !ownerSession || sessionId !== ownerSession) return;
    let response: VerdictQueryResponse;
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
    try {
      (payload.respond as VerdictQueryPayload["respond"])(response);
    } catch {
      // The caller's callback failed; the bus contains listener throws either way.
    }
  });

  pi.registerCommand("verdict", {
    description: "Runtime verification gate: on, once, off, reset, status",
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
        pinned = Boolean(folder);
        ambiguous = !pinned && suggested.length > 1;
        root = folder ? path.resolve(folder) : ambiguous ? null : suggested[0] ?? defaultRoot(ctx.cwd);
        applyMode(command);
        launchDir = ctx.cwd;
        ownerSession = ctx.sessionManager.getSessionId();
        // Prime at arm time: files already changed are basalized, files changed after
        // the arm (even before the first tool) must enter the first revision.
        primeBase();
        writeState(ctx.cwd, ownerSession);
        ctx.ui.setStatus("verdict", `[verdict:${command}]`);
        ctx.ui.notify(
          `Verdict armed (${command}). ${root ? `Project: ${root}` : "Send the absolute project directory before working."}`,
          "info",
        );
        return;
      }

      if (command === "reset") {
        baseline();
        primeBase();
        if (armed !== "off" && ownerSession) writeState(ctx.cwd, ownerSession);
        ctx.ui.notify("Verdict: revision baseline cleared.", "info");
        return;
      }

      if (command !== "status") {
        ctx.ui.notify(`Verdict: unknown argument "${command}". Use on, once, off, reset, or status.`, "info");
        return;
      }

      if (ownerSession) refreshBlockBudget(ownerSession);
      const gate = armed === "off" ? null : evaluate(ctx, ownerSession ?? "");
      const remembered = rememberedIfValid();
      const statusAuthors = mutations.length ? distinctAuthors(mutations) : (remembered?.authors ?? []);
      ctx.ui.notify(
        [
          `Verdict: ${armed}`,
          `project: ${ambiguous ? "<ambiguous>" : root ?? "<not selected>"}`,
          `revision: ${mutations.length === 0 ? "<clean>" : revisionFor(ownerSession ?? "")}`,
          `changes: ${mutations.length}`,
          `authors: ${statusAuthors.join(", ") || "<none>"}`,
          `verifier: ${verifierModel ?? "<not observed>"}`,
          `blocks: ${blocks}/${MAX_BLOCKS}`,
          `outcome: ${outcome}`,
          `gate: ${gate ? (gate.ok ? "satisfied" : gate.code) : "inactive"}`,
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
          observers.track(String(event.toolCallId ?? ""));
        }
        return;
      }

      const sessionId = ctx.sessionManager.getSessionId();
      if (ctx.agent?.kind === "sub" || sessionId !== ownerSession) return;
      const tool = String(event.toolName ?? "");
      if (!root || ambiguous || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
        if (tool === "ask" || tool === "todo") return;
        return { block: true, reason: "Verdict: ask for one absolute project directory before working. Do not guess." };
      }
      if (treeSnapshot === null) primeBase();
      if (MUTATING_TOOLS[tool] === true) onsetCheck(tool, event.input, String(event.toolCallId ?? ""));
      if (tool === "task") observers.track(event.toolCallId);
      if (tool === "task" && mentionsVerifier(event.input)) {
        if (verifierSpawnCount(event.input) > 1) {
          return {
            block: true,
            reason: "Verdict: one verifier per revision. Spawn a single verifier task and retry.",
          };
        }
        let scanned = collect(ctx.cwd, sessionId);
        if (mutations.some((item) => item.model === null && item.tool !== "filesystem")) {
          return { block: true, reason: "Verdict: an AI write has no identifiable model. Investigate before verification." };
        }
        const unknown = mutations.filter((mutation) => mutation.model === null);
        if (unknown.length) {
          const files = [...new Set(unknown.map((mutation) => mutation.path))];
          // Declining answers only the set that was shown; newly appeared files may be asked again.
          const unknownKey = unknown.map((item) => item.seq).sort((a, b) => a - b).join(",");
          if (!declinedKeys.has(unknownKey) && ctx.hasUI) {
            declinedKeys.add(unknownKey);
            const candidates = agentCandidates(unknown);
            const options = [
              {
                label: UNKNOWN_AUTHOR_LABELS.human,
                description: `Você fez pessoalmente todas estas alterações em ${root}?\n${files.join("\n")}`,
              },
              ...(candidates
                ? [
                    {
                      label: UNKNOWN_AUTHOR_LABELS.agent,
                      description: `Um agente desta sessão fez estas alterações. Autores candidatos: ${candidates.join(", ")}.`,
                    },
                  ]
                : []),
              { label: UNKNOWN_AUTHOR_LABELS.cancel, description: "Não atribuir autoria; a verificação bloqueia." },
            ];
            // `select` resolves to the chosen label, or undefined when dismissed/cancelled.
            const choice = await ctx.ui.select("Verdict: autoria desconhecida — quem fez estas alterações?", options);
            if (
              (choice === UNKNOWN_AUTHOR_LABELS.human || choice === UNKNOWN_AUTHOR_LABELS.agent) &&
              ownerSession === sessionId &&
              unknown.every((item) => mutations.includes(item))
            ) {
              if (choice === UNKNOWN_AUTHOR_LABELS.human) {
                // An event landing during the dialog may have attributed an item already; only
                // entries still unattributed scan records may become human.
                for (const item of unknown) {
                  if (item.model === null && item.tool === "filesystem") item.model = "human";
                }
              } else if (candidates) {
                // One contribution per candidate reuses revision, state, status, query and
                // remembered approval; a late attributed event replaces every copy at once.
                for (const item of unknown) {
                  if (item.model !== null || item.tool !== "filesystem") continue;
                  item.model = candidates[0];
                  item.agentAssigned = true;
                  for (const extra of candidates.slice(1)) {
                    mutations.push({
                      seq: item.seq,
                      tool: item.tool,
                      path: item.path,
                      model: extra,
                      fromScan: true,
                      agentAssigned: true,
                    });
                  }
                }
              }
              if (choice === UNKNOWN_AUTHOR_LABELS.human || candidates) {
                declinedKeys.delete(unknownKey);
                writeState(ctx.cwd, sessionId);
                scanned = collect(ctx.cwd, sessionId) ?? scanned;
              }
            }
          }
          if (mutations.some((item) => item.model === null)) {
            return { block: true, reason: "Verdict: authorship not confirmed. Stop and request operator investigation." };
          }
        }
        if (!writeState(ctx.cwd, sessionId)) {
          return { block: true, reason: "Verdict could not publish its state file; verification cannot start." };
        }
        verifierModel = null;
        observedReceipt = null;
        receiptReviewer = null;
        fallbackReview = null;
        fallbackIndependent = false;
        acceptedFallbackRevision = null;
        // The collect scan at spawn is the photograph the receipt will approve;
        // state writes after it land under the receipt prefix, which stamps ignore.
        reviewedStamps = scanned ?? treeSnapshot;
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
      if (MUTATING_TOOLS[tool] !== true) return;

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
    } catch (error) {
      pi.logger.warn("[verdict] mutation observation failed", error);
      return { block: true, reason: "Verdict could not observe this call. Check the selected project directory." };
    }
  });

  pi.on("session_stop", async (_event, ctx) => {
    try {
      captureLive(ctx);
      if (armed === "off") return;

      const sessionId = ctx.sessionManager.getSessionId();
      if (sessionId !== ownerSession) return;
      const scanned = collect(ctx.cwd, sessionId) ?? (root ? scanTree(root) : null);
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

      if (mutations.length === 0) {
        // `once` stays armed until it has verified something. Disarming on an idle turn meant
        // arming and then talking silently turned the gate off before the first edit.
        outcome = "clean";
        blocks = 0;
        blocksRevision = revisionFor(sessionId);
        return;
      }

      const gate = evaluate(ctx, sessionId);
      if (gate.ok) {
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
        if (armed === "once") applyMode("off");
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
      armed = "off";
      outcome = "none";
      suggested = [];
      root = null;
      pinned = false;
      ambiguous = false;
      launchDir = ctx.cwd;
      const branch = ctx.sessionManager.getBranch();
      for (let index = branch.length - 1; index >= 0; index -= 1) {
        const entry = record(branch[index]);
        if (!entry || text(entry.type) !== "custom" || text(entry.customType) !== ENTRY_TYPE) continue;
        const data = record(entry.data);
        const mode = text(data?.mode);
        root = text(data?.root) ?? defaultRoot(ctx.cwd);
        pinned = data?.pinned === true;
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
      const candidates = projectRoots(event.prompt ?? "").filter((dir) => path.relative(ctx.cwd, dir) || defaultRoot(ctx.cwd));
      if (candidates.length) suggested = candidates;
      if (armed === "off") {
        // A prompt naming another root abandons the approved project; the same root
        // alone, or no folder at all, leaves the remembered approval intact.
        if (
          rememberedApproval &&
          candidates.length &&
          !(candidates.length === 1 && samePath(candidates[0], rememberedApproval.root))
        ) {
          rememberedApproval = null;
          accumulatedApproval = null;
        }
        return;
      }
      if (!pinned && candidates.length) {
        ambiguous = candidates.length !== 1;
        const next = candidates[0];
        if (!ambiguous && next && (!root || !samePath(next, root))) {
          if (mutations.length) {
            ambiguous = true;
          } else {
            // Collect against the old root first: an unattributed change since the
            // snapshot keeps the switch ambiguous instead of silently basalizing it.
            collect(ctx.cwd, sessionId);
            if (mutations.length) {
              ambiguous = true;
            } else {
              root = next;
              rememberedApproval = null;
              accumulatedApproval = null;
              primeBase();
              pi.appendEntry(ENTRY_TYPE, { mode: armed, root, pinned });
              writeState(ctx.cwd, sessionId);
            }
          }
        }
      }
      const protocol = [
        `VERDICT GATE ACTIVE (${armed}).`,
        `A turn that changed files may not finish until the change is independently verified:`,
        `1. Spawn the ${VERIFIER_AGENT} subagent with the goal of the change.`,
        !root || ambiguous ? "Ask for one absolute project directory before working." : binding(ctx.cwd, sessionId),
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
      ambiguous = true;
      return;
    }
  });
}
