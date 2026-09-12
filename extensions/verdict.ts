import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const ENTRY_TYPE = "bsk.verdict";
const RECEIPT_DIR = path.join(".omp", "verdict");
const SESSIONS_DIR = "sessions";
const RECEIPT_FILE = "receipt.json";
const STATE_FILE = "current.json";
const VERIFIER_AGENT = "verifier";
const VERIFIER_ROLE = "@verifier";
const MAX_BLOCKS = 2;
const MUTATING_TOOLS: Record<string, true> = { edit: true, write: true, apply_patch: true };
const SECTION_RE = /^\[([^\]#]+)#[0-9A-Fa-f]{4}\]/gm;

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

type TreeScan = Map<string, number>;

const RECEIPT_PREFIX = `${RECEIPT_DIR.replace(/\\/g, "/")}/`;

/**
 * The gate's state is per session, not per directory: two sessions sharing a working directory
 * would otherwise publish to the same file and clobber each other's revision.
 */
export function sessionDir(cwd: string, sessionId: string): string {
  return path.join(cwd, RECEIPT_DIR, SESSIONS_DIR, sessionId);
}

/** Forward-slash form of a session file, for prompts and block messages. */
const sessionLabel = (sessionId: string, file: string): string =>
  `${RECEIPT_DIR.replace(/\\/g, "/")}/${SESSIONS_DIR}/${sessionId}/${file}`;

/**
 * Every file under `root` outside an ignored directory, mapped to its modification time.
 * A directory is entered only when the dirent itself reports one, so a symlink cycle
 * cannot hang the walk.
 */
export function scanTree(root: string): TreeScan {
  const files: TreeScan = new Map();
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
        if (WALK_IGNORES[name] !== true) walk(path.join(dir, name), relative);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        files.set(relative, fs.statSync(path.join(dir, name)).mtimeMs);
      } catch {
        // Vanished between readdir and stat; the next scan reports it as deleted.
      }
    }
  };
  walk(root, "");
  return files;
}

/** Paths changed between two scans, minus the ones a tool already declared. */
export function escapedPaths(before: TreeScan, after: TreeScan, declared: Set<string>): string[] {
  const changed = new Set<string>();
  for (const [file, mtime] of after) {
    if (before.get(file) !== mtime) changed.add(file);
  }
  for (const file of before.keys()) {
    if (!after.has(file)) changed.add(file);
  }
  return [...changed].filter((file) => !file.startsWith(RECEIPT_PREFIX) && !declared.has(file)).sort();
}

/** A tool-supplied path as a forward-slash path relative to the session root. */
export function relativeTo(cwd: string, target: string): string {
  return path.relative(cwd, path.resolve(cwd, target)).replace(/\\/g, "/");
}

export type Armed = "off" | "on" | "once";

export type Mutation = { seq: number; tool: string; path: string };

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
  if (gate.ok && sameFamily(families)) {
    return {
      ok: false,
      code: "same-family",
      detail: `author and ${VERIFIER_ROLE} both resolve to the ${families.author} family, so the check is not independent`,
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

  if (tool === "edit" || tool === "apply_patch") {
    const patch = text(args.input) ?? "";
    const paths = [...patch.matchAll(SECTION_RE)]
      .map((match) => match[1])
      .filter((target) => !isDeviceTarget(target));
    if (paths.length > 0) return paths;
  }
  const candidates = pathArg ? [pathArg] : ["<unknown>"];
  return candidates.filter((target) => !isDeviceTarget(target));
}

export function isReceiptPath(target: string): boolean {
  const normalized = target.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.omp/verdict/") || normalized.startsWith(".omp/verdict/");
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
  if (list(receipt.checks).length === 0) {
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
  let mutations: Mutation[] = [];
  let seq = 0;
  let lastMutationAt = 0;
  let lastVerifierAt = 0;
  let blocks = 0;
  let outcome = "none";
  let ownerSession: string | null = null;
  let treeSnapshot: TreeScan | null = null;

  const baseline = (): void => {
    mutations = [];
    seq = 0;
    lastMutationAt = 0;
    lastVerifierAt = 0;
    blocks = 0;
    treeSnapshot = null;
  };

  const applyMode = (mode: Armed): void => {
    armed = mode;
    baseline();
    outcome = mode === "off" ? "none" : "armed";
    pi.appendEntry(ENTRY_TYPE, { mode });
  };

  const readReceipt = (cwd: string, sessionId: string): { receipt: Receipt; mtime: number } | null => {
    if (!sessionId) return null;
    const target = path.join(sessionDir(cwd, sessionId), RECEIPT_FILE);
    try {
      const parsed = record(JSON.parse(fs.readFileSync(target, "utf8")));
      if (!parsed) return null;
      return { receipt: parsed, mtime: fs.statSync(target).mtimeMs };
    } catch {
      return null;
    }
  };

  // The revision the verifier must copy lives in the filesystem, never in a prompt:
  // a placeholder injected into the protocol is exactly what a model copies back verbatim.
  const writeState = (cwd: string, sessionId: string): void => {
    if (!sessionId) return;
    try {
      const dir = sessionDir(cwd, sessionId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, STATE_FILE),
        `${JSON.stringify(
          {
            session: sessionId,
            revision: computeRevision(mutations),
            changes: mutations.length,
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
    } catch (error) {
      pi.logger.warn("[verdict] state write failed", error);
    }
  };

  const evaluate = (ctx: { cwd: string; models: ModelFacade }, sessionId: string): GateResult => {
    const found = readReceipt(ctx.cwd, sessionId);
    return applyFamilyVeto(
      checkReceipt(found?.receipt ?? null, {
        revision: computeRevision(mutations),
        lastMutationAt,
        lastVerifierAt,
        receiptMtime: found?.mtime ?? 0,
        receiptLabel: sessionLabel(sessionId, RECEIPT_FILE),
      }),
      modelFamilies(ctx.models),
    );
  };

  pi.registerCommand("verdict", {
    description: "Runtime verification gate: on, once, off, reset, status",
    handler: async (args, ctx) => {
      const command = String(args || "").trim().toLowerCase().split(/\s+/)[0] || "status";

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
        if (sameFamily(families)) {
          ctx.ui.notify(
            `Verdict: author and ${VERIFIER_ROLE} share the ${families.author} model family. Point the role at another vendor.`,
            "info",
          );
          return;
        }

        applyMode(command);
        ownerSession = ctx.sessionManager.getSessionId();
        writeState(ctx.cwd, ownerSession);
        ctx.ui.setStatus("verdict", `[verdict:${command}]`);
        ctx.ui.notify(
          `Verdict armed (${command}). Changes get a revision; the session settles as verified only when a receipt matches it.`,
          "info",
        );
        return;
      }

      if (command === "reset") {
        baseline();
        ctx.ui.notify("Verdict: revision baseline cleared.", "info");
        return;
      }

      if (command !== "status") {
        ctx.ui.notify(`Verdict: unknown argument "${command}". Use on, once, off, reset, or status.`, "info");
        return;
      }

      const gate = armed === "off" ? null : evaluate(ctx, ownerSession ?? "");
      ctx.ui.notify(
        [
          `Verdict: ${armed}`,
          `revision: ${mutations.length === 0 ? "<clean>" : computeRevision(mutations)}`,
          `changes: ${mutations.length}`,
          `blocks: ${blocks}/${MAX_BLOCKS}`,
          `outcome: ${outcome}`,
          `gate: ${gate ? (gate.ok ? "satisfied" : gate.code) : "inactive"}`,
        ].join("\n"),
        "info",
      );
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      // Disarmed means disarmed: no observation, no state file, no directory created in the
      // user's project. Arm resets the baseline anyway, so nothing is lost.
      if (armed === "off") return;

      const sessionId = ownerSession ?? "";

      // The safety net for tools that write without naming the file they wrote. Taken on the
      // first call of a cycle, and `tool_call` is pre-execution, so it predates whatever this
      // call is about to do.
      if (treeSnapshot === null) treeSnapshot = scanTree(ctx.cwd);

      const tool = String(event.toolName ?? "");
      if (tool === "task") {
        if (mentionsVerifier(event.input)) lastVerifierAt = Date.now();
        return;
      }
      if (MUTATING_TOOLS[tool] !== true) return;

      const targeted = extractMutationPaths(tool, event.input);
      // Only the verifier writes the receipt. In the owning session, refuse instead of
      // letting the author edit or delete the artifact it is being judged by.
      if (ownerSession && ctx.sessionManager.getSessionId() === ownerSession) {
        const forbidden = targeted.find((target) => isReceiptPath(target));
        if (forbidden) {
          return { block: true, reason: `${RECEIPT_DIR}/ is written by the ${VERIFIER_AGENT} subagent, not by this session` };
        }
      }

      const touched = targeted.filter((target) => !isReceiptPath(target));
      if (touched.length === 0) return;

      seq += 1;
      const at = Date.now();
      for (const target of touched) mutations.push({ seq, tool, path: target });
      lastMutationAt = at;
      writeState(ctx.cwd, sessionId);
    } catch (error) {
      pi.logger.warn("[verdict] mutation observation failed", error);
    }
  });

  pi.on("session_stop", async (_event, ctx) => {
    try {
      if (armed === "off") return;

      const sessionId = ownerSession ?? "";

      // Before the empty check: a change made through bash, eval, or lsp declares no mutation
      // at all, and an empty list is exactly what this has to catch.
      if (treeSnapshot !== null) {
        const declared = new Set(
          mutations
            .map((mutation) => relativeTo(ctx.cwd, mutation.path))
            .filter((file) => file !== "" && !file.startsWith("..")),
        );
        const escaped = escapedPaths(treeSnapshot, scanTree(ctx.cwd), declared);
        treeSnapshot = null;
        if (escaped.length > 0) {
          seq += 1;
          const at = Date.now();
          for (const file of escaped) mutations.push({ seq, tool: "filesystem", path: file });
          lastMutationAt = at;
          writeState(ctx.cwd, sessionId);
        }
      }

      if (mutations.length === 0) {
        // `once` stays armed until it has verified something. Disarming on an idle turn meant
        // arming and then talking silently turned the gate off before the first edit.
        outcome = "clean";
        blocks = 0;
        return;
      }

      const revision = computeRevision(mutations);
      const gate = evaluate(ctx, sessionId);
      if (gate.ok) {
        outcome = "verified";
        // The budget belongs to one unverified revision, not to the session's lifetime.
        // Without this the gate silently stopped enforcing after two blocks ever.
        if (armed === "once") applyMode("off");
        else baseline();
        return;
      }
      if (blocks >= MAX_BLOCKS) {
        outcome = `unverified:${gate.code}`;
        return;
      }

      blocks += 1;
      outcome = `blocked:${gate.code}`;
      return {
        decision: "block" as const,
        reason: [
          `The current revision is not verified (${gate.detail}).`,
          `Spawn the ${VERIFIER_AGENT} subagent with the goal of this change.`,
          `It reads ${sessionLabel(sessionId, STATE_FILE)} for the revision to cite, runs the project's real checks, and writes ${sessionLabel(sessionId, RECEIPT_FILE)}.`,
          `Leave that directory alone yourself, then summarize and finish the turn.`,
        ].join("\n"),
      };
    } catch (error) {
      pi.logger.warn("[verdict] gate evaluation failed", error);
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      ownerSession = ctx.sessionManager.getSessionId();
      const branch = ctx.sessionManager.getBranch();
      for (let index = branch.length - 1; index >= 0; index -= 1) {
        const entry = record(branch[index]);
        if (!entry || text(entry.type) !== "custom" || text(entry.customType) !== ENTRY_TYPE) continue;
        const mode = text(record(entry.data)?.mode);
        if (mode === "on" || mode === "once" || mode === "off") armed = mode;
        break;
      }
      ctx.ui.setStatus("verdict", armed === "off" ? "" : `[verdict:${armed}]`);
      if (armed !== "off") ctx.ui.notify(`Verdict restored: ${armed}.`, "info");
    } catch (error) {
      pi.logger.warn("[verdict] restore failed", error);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (armed === "off") return;
    try {
      const sessionId = ownerSession ?? ctx?.sessionManager?.getSessionId() ?? "";
      if (!sessionId) return;
      const protocol = [
        `VERDICT GATE ACTIVE (${armed}).`,
        `A turn that changed files may not finish until the change is independently verified:`,
        `1. Spawn the ${VERIFIER_AGENT} subagent with the goal of the change.`,
        `2. It reads ${sessionLabel(sessionId, STATE_FILE)} for the revision to cite, runs the project's real checks, and writes ${sessionLabel(sessionId, RECEIPT_FILE)}.`,
        `3. Then summarize and finish.`,
        `Never write, edit, or delete anything under ${RECEIPT_DIR}/ in this session.`,
      ].join("\n");
      const base = event?.systemPrompt ? `${event.systemPrompt}\n\n` : "";
      return { systemPrompt: `${base}${protocol}` };
    } catch (error) {
      pi.logger.warn("[verdict] protocol injection failed", error);
      return;
    }
  });
}
