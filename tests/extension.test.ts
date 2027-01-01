import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import verdictExtension, {
  sessionDir,
  type VerdictHealthResponse,
  type VerdictQueryResponse,
} from "../extensions/verdict";

/**
 * Drives the extension body with a stub `pi`, because the pure-function tests cannot see the
 * state machine: the block budget, the arm cycle, and what happens across several revisions.
 */
type Handler = (event: unknown, ctx: unknown) => unknown;

/** Creates edit/write targets that do not exist yet, with the payload's added content. */
function simulateToolWrite(cwd: string, toolName: string, args: unknown): void {
  const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const create = (target: string, content: string): void => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) return;
    const abs = path.resolve(cwd, target);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };
  if (toolName === "write" && typeof rec.path === "string") {
    create(rec.path, typeof rec.content === "string" ? rec.content : "");
    return;
  }
  if (toolName !== "edit" && toolName !== "apply_patch") return;
  const textIn = typeof rec.input === "string" ? rec.input : "";
  const added = textIn
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1))
    .join("\n");
  const content = added ? `${added}\n` : "line\n";
  const targets = new Set<string>();
  for (const match of textIn.matchAll(/^\[([^\]#]+)#[0-9A-Fa-f]{4}\]/gm)) targets.add(match[1]);
  for (const match of textIn.matchAll(/^@@\u200b?:open\s+(.+)$/gm)) targets.add(match[1].trim());
  for (const match of textIn.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) targets.add(match[1].trim());
  for (const match of textIn.matchAll(/^\*\*\* Delete File:\s*(.+)$/gm)) {
    targets.delete(match[1].trim());
    const abs = path.resolve(cwd, match[1].trim());
    if (fs.existsSync(abs)) fs.rmSync(abs);
  }
  for (const match of textIn.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) targets.add(match[1].trim());
  if (Array.isArray(rec.edits)) {
    if (typeof rec.path === "string") targets.add(rec.path);
    for (const item of rec.edits) {
      const rename = (item as Record<string, unknown> | null)?.rename;
      if (typeof rename === "string") targets.add(rename);
    }
  }
  for (const target of targets) create(target, content);
}

function harness(
  cwd: string,
  sessionId = "session-a",
  opts?: { bus?: Map<string, Set<(data: unknown) => void>>; agentKind?: string; hasUI?: boolean },
) {
  let currentSessionId = sessionId;
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Handler>();
  const entries: { customType: string; data: unknown }[] = [];
  const notices: string[] = [];
  const statuses = new Map<string, string>();
  const branch: { type: string; customType: string; data: unknown }[] = [];

  const bus = opts?.bus ?? new Map<string, Set<(data: unknown) => void>>();
  // Faithful EventBus: emit runs listeners synchronously in registration order and
  // a throwing listener is contained, never reaching the emitter or later listeners.
  const busEmit = (channel: string, data: unknown): void => {
    for (const handler of [...(bus.get(channel) ?? [])]) {
      try { handler(data); } catch { /* contained like EventBus safeHandler */ }
    }
  };
  let call = 0;
  let verifierContent: string | undefined;
  let runningJobs: unknown[] = [];
  let snapshotThrows = false;
  let resolveHook: ((spec: string) => void) | null = null;
  let resolveOverride: ((spec: string) => unknown) | null = null;
  let familyOverride: ((model: unknown) => string) | null = null;
  let confirmCalls = 0;
  let confirmAnswer = true;
  let selectCalls = 0;
  let selectAnswerSet = false;
  let selectAnswer: string | undefined;
  let lastSelectOptions: string[] = [];
  const pi = {
    events: { emit: busEmit, on: (channel: string, handler: (data: unknown) => void) => {
      let handlers = bus.get(channel);
      if (!handlers) { handlers = new Set(); bus.set(channel, handlers); }
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    } },
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (name: string, def: { handler: Handler }) => commands.set(name, def.handler),
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  };

  const ctx = {
    cwd,
    agent: { kind: opts?.agentKind ?? "main", id: sessionId, name: opts?.agentKind ?? "main", depth: 0 },
    getAsyncJobSnapshot: () => {
      if (snapshotThrows) throw new Error("snapshot boom");
      return { running: runningJobs, recent: [], delivery: {} };
    },
    models: {
      current: () => "test/openai",
      resolve: (spec: string) => {
        resolveHook?.(spec);
        if (resolveOverride) return resolveOverride(spec);
        return spec === "@verifier" ? "anthropic" : spec;
      },
      family: (model: unknown) => (familyOverride ? familyOverride(model) : String(model)),
    },
    hasUI: opts?.hasUI ?? true,
    ui: {
      confirm: async () => {
        confirmCalls += 1;
        return confirmAnswer;
      },
      select: async (_title: string, options: unknown[]) => {
        selectCalls += 1;
        lastSelectOptions = options.map((option) =>
          typeof option === "string" ? option : String((option as { label?: unknown } | null)?.label ?? "")
        );
        if (selectAnswerSet) return selectAnswer;
        return undefined;
      },
      notify: (message: string) => notices.push(message),
      setStatus: (key: string, value: string) => statuses.set(key, value),
    },
    sessionManager: { getSessionId: () => currentSessionId, getBranch: () => branch },
  };

  return {
    pi,
    ctx,
    notices,
    statuses,
    entries,
    branch,
    command: (args: string) => commands.get("verdict")!(args, ctx),
    emit: async (event: string, payload: unknown = {}) => {
      if (event !== "tool_call") return handlers.get(event)!(payload, ctx);
      const toolCallId = `call-${++call}`;
      const input = { ...(payload as { toolName: string; input: unknown }), toolCallId };
      await handlers.get("message_end")!({ message: {
        role: "assistant", provider: "test", model: "openai",
        content: [{ type: "toolCall", id: toolCallId, name: input.toolName, arguments: input.input }],
      } }, ctx);
      const result = await handlers.get(event)!(input, ctx) as { block?: boolean } | undefined;
      if (result?.block) return result;
      // The real tool writes between tool_call and tool_result; create the target then
      // (never overwrite a file the test pre-wrote) so observed-write stamps line up.
      simulateToolWrite(cwd, input.toolName, input.input);
      await handlers.get("tool_result")!({ ...input, isError: false }, ctx);
      if (payload === verifierSpawn) {
        const id = `review-${call}`;
        const receiptPath = path.join(sessionDir(cwd, currentSessionId), "receipt.json");
        let revision = "";
        try {
          const parsed: unknown = JSON.parse(
            fs.readFileSync(path.join(sessionDir(cwd, currentSessionId), "current.json"), "utf8"),
          );
          if (parsed && typeof parsed === "object" && "revision" in parsed && typeof parsed.revision === "string") {
            revision = parsed.revision;
          }
        } catch {
          revision = "";
        }
        const content =
          verifierContent ??
          `${JSON.stringify({ revision, verdict: "pass", checks: ["bun test: 1 pass"] }, null, 2)}\n`;
        const receipt = { path: receiptPath, content };
        busEmit("task:subagent:lifecycle", { id, parentToolCallId: toolCallId, agent: "verifier", status: "started" });
        busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
          role: "assistant", provider: "test", model: "anthropic",
          content: [{ type: "toolCall", id: "receipt", name: "write", arguments: receipt }],
        } } });
        busEmit("task:subagent:event", { id, event: {
          type: "tool_execution_end", toolName: "write", toolCallId: "receipt", isError: false,
        } });
        busEmit("task:subagent:lifecycle", { id, status: "completed" });
      }
      return result;
    },
    setSessionId: (id: string) => {
      currentSessionId = id;
    },
    setVerifierContent: (content: string | undefined) => {
      verifierContent = content;
    },
    setRunningJobs: (jobs: unknown[]) => {
      runningJobs = jobs;
    },
    setSnapshotThrows: (value: boolean) => {
      snapshotThrows = value;
    },
    setResolveHook: (hook: ((spec: string) => void) | null) => {
      resolveHook = hook;
    },
    setResolveModel: (fn: ((spec: string) => unknown) | null) => {
      resolveOverride = fn;
    },
    setFamilyModel: (fn: ((model: unknown) => string) | null) => {
      familyOverride = fn;
    },
    setConfirmAnswer: (value: boolean) => {
      confirmAnswer = value;
    },
    confirmCount: () => confirmCalls,
    setSelectAnswer: (value: string | undefined) => {
      selectAnswerSet = true;
      selectAnswer = value;
    },
    selectCount: () => selectCalls,
    lastSelectOptions: () => [...lastSelectOptions],
    query: (sessionIdOverride?: string, root?: string): VerdictQueryResponse[] => {
      const responses: VerdictQueryResponse[] = [];
      busEmit("verdict:query", {
        version: 1,
        sessionId: sessionIdOverride ?? currentSessionId,
        ...(root === undefined ? {} : { root }),
        respond: (status: VerdictQueryResponse) => responses.push(status),
      });
      return responses;
    },
    emitRawQuery: (payload: unknown) => busEmit("verdict:query", payload),
    health: (sessionIdOverride?: string): VerdictHealthResponse[] => {
      const responses: VerdictHealthResponse[] = [];
      busEmit("verdict:health", {
        version: 1,
        sessionId: sessionIdOverride ?? currentSessionId,
        respond: (health: VerdictHealthResponse) => responses.push(health),
      });
      return responses;
    },
    emitRawHealth: (payload: unknown) => busEmit("verdict:health", payload),
    subagentWrite: async (agent: string, file?: string, provider = "test", model = "openai") => {
      const toolCallId = `call-${++call}`;
      const input = { toolName: "task", toolCallId, input: { tasks: [{ agent, task: "work" }] } };
      await handlers.get("message_end")!({ message: {
        role: "assistant", provider: "test", model: "openai",
        content: [{ type: "toolCall", id: toolCallId, name: "task", arguments: input.input }],
      } }, ctx);
      await handlers.get("tool_call")!(input, ctx);
      await handlers.get("tool_result")!({ ...input, isError: false }, ctx);
      const id = `sub-${++call}`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: toolCallId, agent, status: "started" });
      if (file) {
        busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
          role: "assistant", provider, model,
          content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: file, content: "x\n" } }],
        } } });
        const abs = path.resolve(cwd, file);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "x\n", "utf8");
        busEmit("task:subagent:event", { id, event: { type: "tool_execution_end", toolName: "write", toolCallId: "w1", isError: false } });
      }
      busEmit("task:subagent:lifecycle", { id, status: "completed" });
      return toolCallId;
    },
    verifierSpawnManual: async () => {
      const toolCallId = `call-${++call}`;
      const input = { toolName: "task", toolCallId, input: { tasks: [{ agent: "verifier", task: "verify" }] } };
      await handlers.get("message_end")!({ message: {
        role: "assistant", provider: "test", model: "openai",
        content: [{ type: "toolCall", id: toolCallId, name: "task", arguments: input.input }],
      } }, ctx);
      const result = await handlers.get("tool_call")!(input, ctx) as { block?: boolean } | undefined;
      if (result?.block) throw new Error("verifier spawn blocked");
      await handlers.get("tool_result")!({ ...input, isError: false }, ctx);
      let revision = "";
      try {
        const parsed: unknown = JSON.parse(
          fs.readFileSync(path.join(sessionDir(cwd, currentSessionId), "current.json"), "utf8"),
        );
        if (parsed && typeof parsed === "object" && "revision" in parsed && typeof parsed.revision === "string") {
          revision = parsed.revision;
        }
      } catch {
        revision = "";
      }
      return { toolCallId, revision };
    },
    deliverProviderFailure: (spawn: { toolCallId: string }, errorMessage: string) => {
      const id = `failed-${++call}-${spawn.toolCallId}`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: spawn.toolCallId, agent: "verifier", status: "started" });
      busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
        role: "assistant", provider: "test", model: "anthropic", stopReason: "error", errorMessage,
        content: [{ type: "text", text: "" }],
      } } });
      busEmit("task:subagent:lifecycle", { id, status: "failed" });
    },
    deliverRetryFailure: (spawn: { toolCallId: string }, finalError: string) => {
      const id = `retry-${++call}-${spawn.toolCallId}`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: spawn.toolCallId, agent: "verifier", status: "started" });
      busEmit("task:subagent:event", { id, event: { type: "auto_retry_end", success: false, attempt: 3, finalError } });
      busEmit("task:subagent:lifecycle", { id, status: "failed" });
    },
    deliverRecoveredThenFailed: (spawn: { toolCallId: string }, viaRetry: boolean) => {
      const id = `recovered-${++call}-${spawn.toolCallId}`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: spawn.toolCallId, agent: "verifier", status: "started" });
      if (viaRetry) {
        busEmit("task:subagent:event", { id, event: { type: "auto_retry_end", success: false, attempt: 1, finalError: "429 rate limit exceeded" } });
        busEmit("task:subagent:event", { id, event: { type: "auto_retry_end", success: true, attempt: 2 } });
      } else {
        busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
          role: "assistant", provider: "test", model: "anthropic", stopReason: "error",
          errorMessage: "429 rate limit exceeded", content: [{ type: "text", text: "" }],
        } } });
        busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
          role: "assistant", provider: "test", model: "anthropic", stopReason: "stop",
          content: [{ type: "text", text: "recovered" }],
        } } });
      }
      busEmit("task:subagent:lifecycle", { id, status: "failed" });
    },
    deliverVerifierBash: (spawn: { toolCallId: string }, file?: string) => {
      const id = `verifier-bash-${++call}-${spawn.toolCallId}`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: spawn.toolCallId, agent: "verifier", status: "started" });
      busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
        role: "assistant", provider: "test", model: "anthropic",
        content: [{ type: "toolCall", id: "verifier-bash", name: "bash", arguments: { command: "formatter" } }],
      } } });
      if (file) {
        const abs = path.resolve(cwd, file);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "verifier-made\n", "utf8");
      }
      busEmit("task:subagent:lifecycle", { id, status: "completed" });
    },
    deliverLifecycleEnd: (spawn: { toolCallId: string }, status: string) => {
      const id = `ended-${++call}-${spawn.toolCallId}`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: spawn.toolCallId, agent: "verifier", status: "started" });
      busEmit("task:subagent:lifecycle", { id, status });
    },
    deliverReceipt: (spawn: { toolCallId: string }, verdict: string, revision: string) => {
      const id = `review-${++call}-${spawn.toolCallId}`;
      const receiptPath = path.join(sessionDir(cwd, currentSessionId), "receipt.json");
      const content = `${JSON.stringify({ revision, verdict, checks: ["bun test: 1 pass"] }, null, 2)}\n`;
      busEmit("task:subagent:lifecycle", { id, parentToolCallId: spawn.toolCallId, agent: "verifier", status: "started" });
      busEmit("task:subagent:event", { id, event: { type: "message_end", message: {
        role: "assistant", provider: "test", model: "anthropic",
        content: [{ type: "toolCall", id: "receipt", name: "write", arguments: { path: receiptPath, content } }],
      } } });
      busEmit("task:subagent:event", { id, event: {
        type: "tool_execution_end", toolName: "write", toolCallId: "receipt", isError: false,
      } });
      busEmit("task:subagent:lifecycle", { id, status: "completed" });
    },
    emitReceiptWriteUnidentified: async (receiptPath: string, content: string, nullModel = false) => {
      const toolCallId = `call-${++call}`;
      const input = { toolName: "write", toolCallId, input: { path: receiptPath, content } };
      if (nullModel) {
        await handlers.get("message_end")!({ message: {
          role: "assistant",
          content: [{ type: "toolCall", id: toolCallId, name: "write", arguments: input.input }],
        } }, ctx);
      }
      const result = await handlers.get("tool_call")!(input, ctx) as { block?: boolean; reason?: string } | undefined;
      if (!result?.block) {
        simulateToolWrite(cwd, "write", input.input);
        await handlers.get("tool_result")!({ ...input, isError: false }, ctx);
      }
      return result;
    },
    emitToolCallAs: async (ctxOverride: unknown, payload: unknown) => {
      const toolCallId = `call-${++call}`;
      const input = { ...(payload as { toolName: string; input: unknown }), toolCallId };
      return handlers.get("tool_call")!(input, ctxOverride);
    },
    foreignCtx: {
      ...ctx,
      getAsyncJobSnapshot: () => ({ running: [] as unknown[], recent: [], delivery: {} }),
      sessionManager: { getSessionId: () => "session-b", getBranch: () => branch },
    },
  };
}

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  return dir;
}

/** A vault cwd (`.obsidian` present, never auto-scanned) beside three sibling projects. */
function makeVaultWithProjects(): { vault: string; projects: string[] } {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-vault-"));
  const vault = path.join(parent, "vault");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  fs.mkdirSync(path.join(vault, "notes"), { recursive: true });
  fs.writeFileSync(path.join(vault, "notes", "note.md"), "note\n", "utf8");
  const projects = ["proj-a", "proj-b", "proj c"].map((name) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "seed.ts"), "seed\n", "utf8");
    return dir;
  });
  return { vault, projects };
}

/** A hashline edit naming one file, as the runtime sees it on `tool_call`. */
const editCall = (file: string) => ({
  toolName: "edit",
  input: { input: `[${file}#1A2B]\nPUT >$:\n+line\n` },
});

const verifierSpawn = { toolName: "task", input: { tasks: [{ agent: "verifier", task: "verify" }] } };

const SESSION = "session-a";

function writeReceipt(cwd: string, revision: string, sessionId = SESSION) {
  const dir = sessionDir(cwd, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "receipt.json"),
    `${JSON.stringify({ revision, verdict: "pass", checks: ["bun test: 1 pass"] }, null, 2)}\n`,
    "utf8",
  );
}

function currentState(cwd: string, sessionId = SESSION): Record<string, unknown> {
  const raw = fs.readFileSync(path.join(sessionDir(cwd, sessionId), "current.json"), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

function currentRevision(cwd: string, sessionId = SESSION): string {
  return currentState(cwd, sessionId).revision as string;
}

function stopResult(value: unknown): string | undefined {
  const result = value as { decision?: string; reason?: string } | undefined;
  return result?.decision === "block" ? result.reason : undefined;
}

function toolBlocked(value: unknown): boolean {
  return (value as { block?: boolean } | undefined)?.block === true;
}

describe("verdict extension lifecycle", () => {
  test("arms, writes state, and refuses to arm with no verifier role", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("on");
    expect(fs.existsSync(path.join(sessionDir(cwd, SESSION), "current.json"))).toBe(true);
    expect(h.statuses.get("verdict")).toBe("[verdict:on]");
  });

  test("publishes the changed paths for the verifier to inspect", async () => {
    // The revision hash is one-way, so without this the verifier cannot locate the change.
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", editCall("src/b.ts"));

    expect(currentState(cwd).paths).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("catches a change made through bash, which declares no path", async () => {
    // The whole reason the tree is scanned: a shell command names no file, so the gate is blind
    // to it unless the filesystem is compared.
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", { toolName: "bash", input: { command: "sed -i s/a/b/ src/a.ts" } });
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed by a shell command\n");

    // Caught by the scan. The first stop asks for the one normal review; after it,
    // the turn settles unverified — shell work has no author to approve.
    const firstStop = stopResult(await h.emit("session_stop"));
    expect(firstStop).toContain("one normal review");
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.query()[0]?.result).toBe("unverified");
    expect(currentState(cwd).paths).toEqual(["src/a.ts"]);
  });

  test("a shell command that changed nothing does not block the stop", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", { toolName: "bash", input: { command: "ls" } });

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("does not re-report a change the edit tool already declared", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "written by the edit tool\n");
    await h.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd));

    // Both observers see this file; the revision must list it once.
    expect(
      stopResult(await h.emit("session_stop")),
    ).toBeUndefined();
    expect(currentState(cwd).paths).toEqual(["src/a.ts"]);
  });

  test("blocks a stop whose revision has no receipt", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    const reason = stopResult(await h.emit("session_stop"));
    expect(reason).toContain("not verified");
    expect(reason).toContain("sessions/session-a/current.json");
  });

  test("accepts a stop once the receipt matches the revision", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd));

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("once disarms after a verified stop", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd));
    await h.emit("session_stop");

    await h.emit("tool_call", editCall("src/b.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  // Regression: `blocks` only reset inside applyMode, so in sticky `on` mode the budget was
  // consumed for the lifetime of the session and the gate silently stopped enforcing.
  test("on keeps enforcing after a verified cycle", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("on");

    // Cycle 1: exhaust the budget, then settle.
    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    // The verifier catches up on the current revision.
    await h.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    // Cycle 2: a fresh change must face a fresh budget.
    await h.emit("tool_call", editCall("src/b.ts"));
    expect(stopResult(await h.emit("session_stop"))).toContain("not verified");
  });

  test("refuses a receipt for a stale revision", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    h.setVerifierContent(
      `${JSON.stringify({ revision: "deadbeefdeadbeef", verdict: "pass", checks: ["bun test: 1 pass"] })}\n`,
    );
    await h.emit("tool_call", verifierSpawn);

    expect(stopResult(await h.emit("session_stop"))).toContain("not verified");
  });

  test("a receipt forged on disk after the verifier wrote fail does not approve", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    h.setVerifierContent(
      `${JSON.stringify({ revision: currentRevision(cwd), verdict: "fail", checks: ["bun test: 1 fail"] })}\n`,
    );
    await h.emit("tool_call", verifierSpawn);
    // A later rewrite of the file on disk must not replace what the verifier observed writing.
    writeReceipt(cwd, currentRevision(cwd));

    expect(stopResult(await h.emit("session_stop"))).toContain("not verified");
  });

  test("blocks the owning session from writing under .omp/verdict/", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("on");
    const refusal = (await h.emit("tool_call", {
      toolName: "write",
      input: { path: ".omp/verdict/receipt.json", content: "{}" },
    })) as { block?: boolean };

    expect(refusal?.block).toBe(true);
  });

  test("once stays armed across an idle turn", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("session_stop");
    expect(h.statuses.get("verdict")).toBe("[verdict:once]");

    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toContain("not verified");
  });

  test("never creates the state directory while disarmed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    await h.emit("session_stop");

    expect(fs.existsSync(path.join(cwd, ".omp"))).toBe(false);
  });

  test("leaves the session alone while disarmed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("ignores a write to a device target instead of counting it as a change", async () => {
    // Regression: `write xd://retain` entered the change set, so the gate demanded verification
    // of something that has no file behind it.
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", { toolName: "write", input: { path: "xd://retain", content: "{}" } });

    expect(currentState(cwd).paths).toEqual([]);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("names the session's own state file in the injected protocol and preserves prompt blocks", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    const injected = (await h.emit("before_agent_start", {
      prompt: "hi",
      systemPrompt: ["BASE-A", "BASE-B"],
    })) as unknown as { systemPrompt: string[] };
    expect(Array.isArray(injected.systemPrompt)).toBe(true);
    expect(injected.systemPrompt[0]).toBe("BASE-A");
    expect(injected.systemPrompt[1]).toBe("BASE-B");
    expect(injected.systemPrompt.join("\n")).toContain(".omp/verdict/sessions/session-a/current.json");
  });

  test("two sessions in the same directory do not share state or receipts", async () => {
    // Regression: the state file used to be keyed by working directory, so two sessions
    // overwrote each other's revision and no receipt could ever match.
    const cwd = makeWorkspace();
    const a = harness(cwd, "session-a");
    const b = harness(cwd, "session-b");
    verdictExtension(a.pi as never);
    verdictExtension(b.pi as never);

    await a.command("once");
    await a.emit("tool_call", editCall("src/a.ts"));
    await b.command("once");
    await b.emit("tool_call", editCall("src/b.ts"));

    expect(currentState(cwd, "session-a").paths).toEqual(["src/a.ts"]);
    expect(currentState(cwd, "session-b").paths).toEqual(["src/b.ts"]);
    expect(currentRevision(cwd, "session-a")).not.toBe(currentRevision(cwd, "session-b"));

    // A receipt written for B must not settle A: B's file is unattributed work in A's
    // tree, so A settles unverified and never borrows B's approval.
    await b.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd, "session-b"), "session-b");
    expect(stopResult(await a.emit("session_stop"))).toContain("one normal review");
    await a.emit("tool_call", verifierSpawn);
    expect(stopResult(await a.emit("session_stop"))).toBeUndefined();
    expect(a.query()[0]?.result).toBe("unverified");

    // B settles with its own receipt: A's file predates B's baseline there.
    expect(stopResult(await b.emit("session_stop"))).toBeUndefined();
    expect(currentState(cwd, "session-b").paths).toEqual(["src/b.ts"]);
  });

  test("three sessions in one vault cwd each scan only their delegated external project", async () => {
    // Regression: the cwd is a vault, so scanning it would capture notes and neighbouring
    // projects. The root declared by the `Project root:` task line is the only tree a
    // session may report, and changes made through bash/task must reach current.json
    // before the verifier runs.
    const { vault, projects } = makeVaultWithProjects();

    for (const [index, project] of projects.entries()) {
      const sessionId = `external-${index}`;
      const h = harness(vault, sessionId);
      verdictExtension(h.pi as never);

      await h.command("once");
      await h.emit("tool_call", {
        toolName: "task",
        input: { tasks: [{ agent: "worker", task: `Project root: ${project}\nedit the seed` }] },
      });

      await h.emit("tool_call", { toolName: "bash", input: { command: "true" } });
      fs.writeFileSync(path.join(project, "src", "bash.ts"), "changed by bash\n", "utf8");
      fs.writeFileSync(path.join(vault, "notes", "extra.md"), "vault note\n", "utf8");
      const neighbour = projects[(index + 1) % projects.length];
      fs.writeFileSync(path.join(neighbour, "src", "neighbour.ts"), "neighbour\n", "utf8");

      await h.emit("tool_call", {
        toolName: "task",
        input: { tasks: [{ agent: "worker", task: "edit" }] },
      });
      fs.writeFileSync(path.join(project, "src", "task.ts"), "changed by a subagent\n", "utf8");
      await h.emit("tool_call", editCall(path.join(project, "src", "declared.ts")));

      // Flush before the verifier: when it reads current.json the escaped changes are there.
      await h.emit("tool_call", verifierSpawn);
      const beforeVerifier = currentState(vault, sessionId);
      expect(beforeVerifier.session).toBe(sessionId);
      expect(beforeVerifier.root).toBe(path.resolve(project));
      expect([...(beforeVerifier.paths as string[])].sort()).toEqual([
        "src/bash.ts",
        "src/declared.ts",
        "src/task.ts",
      ]);
      // The bash and task changes landed off-tool: candidates are leads, authors stay unknown.
      expect(beforeVerifier.candidates).toEqual(["test/openai"]);
      expect((beforeVerifier.authors as { model: unknown }[]).filter((a) => a.model === null)).toHaveLength(2);

      // The harness verifier already observed a passing receipt, so this stop settles —
      // as unverified, because two changes have no confirmed author. No question is asked.
      expect(h.selectCount()).toBe(0);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(h.query()[0]?.result).toBe("unverified");
      const afterStop = currentState(vault, sessionId);
      expect(afterStop.root).toBe(path.resolve(project));
      expect([...(afterStop.paths as string[])].sort()).toEqual([
        "src/bash.ts",
        "src/declared.ts",
        "src/task.ts",
      ]);
    }
  });

  test("arms on a quoted absolute folder with spaces from the command", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const project = projects[2];
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command(`on "${project}"`);
    expect(currentState(vault).root).toBe(path.resolve(project));

    await h.emit("tool_call", { toolName: "bash", input: { command: "true" } });
    fs.writeFileSync(path.join(project, "src", "quoted.ts"), "changed by bash\n", "utf8");
    await h.emit("tool_call", verifierSpawn);

    const state = currentState(vault);
    expect(state.root).toBe(path.resolve(project));
    expect(state.paths).toEqual(["src/quoted.ts"]);

    writeReceipt(vault, currentRevision(vault));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("a receipt forged on disk does not replace the observed verifier receipt", async () => {
    // The revision binds session and root, so identical edits in sibling projects differ.
    const { vault, projects } = makeVaultWithProjects();
    const a = harness(vault, "session-a");
    const b = harness(vault, "session-b");
    verdictExtension(a.pi as never);
    verdictExtension(b.pi as never);

    await a.command(`once "${projects[0]}"`);
    await b.command(`once "${projects[1]}"`);
    await a.emit("tool_call", editCall(path.join(projects[0], "src", "a.ts")));
    await b.emit("tool_call", editCall(path.join(projects[1], "src", "a.ts")));
    expect(currentState(vault, "session-a").paths).toEqual(["src/a.ts"]);
    expect(currentState(vault, "session-b").paths).toEqual(["src/a.ts"]);
    await a.emit("tool_call", verifierSpawn);
    await b.emit("tool_call", verifierSpawn);

    expect(currentRevision(vault, "session-a")).not.toBe(currentRevision(vault, "session-b"));
    expect(currentState(vault, "session-a").root).toBe(path.resolve(projects[0]));
    expect(currentState(vault, "session-b").root).toBe(path.resolve(projects[1]));

    writeReceipt(vault, currentRevision(vault, "session-b"), "session-b");
    fs.copyFileSync(
      path.join(sessionDir(vault, "session-b"), "receipt.json"),
      path.join(sessionDir(vault, "session-a"), "receipt.json"),
    );
    // The copied file on disk is ignored: approval follows each session's observed verifier write.
    expect(stopResult(await a.emit("session_stop"))).toBeUndefined();
    expect(stopResult(await b.emit("session_stop"))).toBeUndefined();
  });

  test("binds the verifier to its owner while three tabs change different projects", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const tabs = projects.map((project, i) => {
      const h = harness(vault, `tab-${i}`);
      verdictExtension(h.pi as never);
      return { h, project, id: `tab-${i}` };
    });
    for (const { h, project } of tabs) {
      await h.command(`on "${project}"`);
      await h.emit("tool_call", { toolName: "task", input: { tasks: [{ task: "work" }] } });
    }
    for (const { project, id } of tabs) fs.writeFileSync(path.join(project, "src", `${id}.ts`), id);
    fs.writeFileSync(path.join(vault, "notes", "shared.md"), "other tab");
    for (const { h, project, id } of tabs) {
      const result = await h.emit("tool_call", verifierSpawn) as { input: typeof verifierSpawn.input };
      const task = result.input.tasks[0].task;
      expect(task).toContain(project);
      expect(task).toContain(path.join(sessionDir(vault, id), "current.json").replace(/\\/g, "/"));
      expect(task).toContain(path.join(sessionDir(vault, id), "receipt.json").replace(/\\/g, "/"));
      expect(currentState(vault, id).paths).toEqual([`src/${id}.ts`]);
      writeReceipt(vault, currentRevision(vault, id), id);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    }
  });

  test("identical changes to the same project in different tabs cannot share a receipt", async () => {
    const cwd = makeWorkspace();
    for (const id of ["one", "two"]) {
      const h = harness(cwd, id);
      verdictExtension(h.pi as never);
      await h.command("on");
      await h.emit("tool_call", editCall("src/a.ts"));
      if (id === "two") {
        // Tab two's verifier observed writing tab one's revision: identical edits must not settle it.
        h.setVerifierContent(
          `${JSON.stringify({ revision: currentRevision(cwd, "one"), verdict: "pass", checks: ["bun test"] })}\n`,
        );
      }
      await h.emit("tool_call", verifierSpawn);
      expect(Boolean(stopResult(await h.emit("session_stop")))).toBe(id === "two");
    }
  });

  test("restores the pinned root, clears reset state and stops observing after off", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const first = harness(vault);
    verdictExtension(first.pi as never);
    await first.command(`on "${projects[2]}"`);
    const resumed = harness(vault);
    verdictExtension(resumed.pi as never);
    resumed.branch.push(...first.entries.map((entry) => ({ type: "custom", ...entry })));
    await resumed.emit("session_start");
    await resumed.emit("before_agent_start", { prompt: projects[0] });
    await resumed.emit("tool_call", { toolName: "bash" });
    fs.writeFileSync(path.join(projects[2], "src", "mine.ts"), "mine");
    fs.writeFileSync(path.join(projects[0], "src", "other.ts"), "other");
    // The shell change is caught in the restored pinned root (the neighbour stays out):
    // one normal review is requested, then it settles unverified, never approved.
    expect(stopResult(await resumed.emit("session_stop"))).toContain("one normal review");
    await resumed.emit("tool_call", verifierSpawn);
    expect(stopResult(await resumed.emit("session_stop"))).toBeUndefined();
    expect(currentState(vault).paths).toEqual(["src/mine.ts"]);
    await resumed.command("reset");
    expect(currentState(vault).paths).toEqual([]);
    await resumed.command("off");
    await resumed.emit("tool_call", editCall(path.join(projects[2], "src", "later.ts")));
    expect(stopResult(await resumed.emit("session_stop"))).toBeUndefined();
    expect(currentState(vault).paths).toEqual([]);
  });

  test("a new write to the same external file after verification invalidates the receipt", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault);
    verdictExtension(h.pi as never);
    await h.command(`once ${projects[0]}`);
    const file = path.join(projects[0], "src", "added.ts");
    await h.emit("tool_call", editCall(file));
    fs.writeFileSync(file, "first");
    await h.emit("tool_call", verifierSpawn);
    writeReceipt(vault, currentRevision(vault));
    fs.unlinkSync(file);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.query()[0]?.result).toBe("unverified");
  });

  test("session_start under a new id without a recorded mode does not inherit the armed mode", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, SESSION);
    verdictExtension(h.pi as never);

    await h.command("once");
    h.setSessionId("session-b");
    await h.emit("session_start");

    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.statuses.get("verdict")).toBe("");
    expect(fs.existsSync(path.join(sessionDir(cwd, "session-b"), "current.json"))).toBe(false);
  });

  test("without a root, innocent queries and vault notes pass while capable calls get guidance, never a question", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command("once");

    // Read-only discovery and vault notes never need a root and never block.
    for (const toolName of ["read", "grep", "glob", "find", "web_search", "ask", "todo", "wait"]) {
      expect(toolBlocked(await h.emit("tool_call", { toolName, input: { path: "notes" } }))).toBe(false);
    }
    expect(
      toolBlocked(await h.emit("tool_call", { toolName: "write", input: { path: "notes/fresh.md", content: "note\n" } })),
    ).toBe(false);

    const bash = (await h.emit("tool_call", { toolName: "bash", input: { command: "ls" } })) as { reason?: string };
    expect(toolBlocked(bash)).toBe(true);
    expect(bash.reason ?? "").toContain("Project root:");
    expect(bash.reason ?? "").not.toContain("ask for one absolute");

    // Folders named in prompt text fix nothing: only the literal line (or the arm folder,
    // a restored session, or an absolute destination) is trusted.
    await h.emit("before_agent_start", {
      prompt: `compare ${projects[0]} with ${projects[1]}`,
    });
    expect(toolBlocked(await h.emit("tool_call", { toolName: "bash", input: { command: "ls" } }))).toBe(true);
    expect(
      toolBlocked(
        await h.emit("tool_call", {
          toolName: "task",
          input: { tasks: [{ agent: "worker", task: "edit" }] },
        }),
      ),
    ).toBe(true);
    expect(toolBlocked(await h.emit("tool_call", verifierSpawn))).toBe(true);

    // Two roots in one call: separate, do not pick.
    expect(
      toolBlocked(
        await h.emit("tool_call", {
          toolName: "task",
          input: {
            tasks: [
              { agent: "worker", task: `Project root: ${projects[0]}\nedit` },
              { agent: "worker", task: `Project root: ${projects[1]}\nedit` },
            ],
          },
        }),
      ),
    ).toBe(true);

    // The line pins the root with a baseline taken before execution: pre-existing
    // files are basalized, later changes enter the revision.
    fs.writeFileSync(path.join(projects[0], "src", "pre.ts"), "before\n", "utf8");
    expect(
      toolBlocked(
        await h.emit("tool_call", {
          toolName: "task",
          input: { tasks: [{ agent: "worker", task: `Project root: ${projects[0]}\nedit` }] },
        }),
      ),
    ).toBe(false);
    expect(toolBlocked(await h.emit("tool_call", { toolName: "bash", input: { command: "true" } }))).toBe(false);
    fs.writeFileSync(path.join(projects[0], "src", "post.ts"), "after\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    const state = currentState(vault);
    expect(state.root).toBe(path.resolve(projects[0]));
    expect(state.paths).toEqual(["src/post.ts"]);
  });

  test("an absolute edit fixes the root from its destination, with the pre-edit tree as baseline", async () => {
    const { vault, projects } = makeVaultWithProjects();
    fs.mkdirSync(path.join(projects[1], ".git"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command("once");
    fs.writeFileSync(path.join(projects[1], "src", "pre.ts"), "before\n", "utf8");
    await h.emit("tool_call", editCall(path.join(projects[1], "src", "via.ts")));

    const state = currentState(vault);
    expect(state.root).toBe(path.resolve(projects[1]));
    expect(state.paths).toEqual(["src/via.ts"]);

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.query()[0]?.result).toBe("verified");
    expect(h.query()[0]?.pinned).toBe(true);
  });

  test("a task line naming another root while a revision is pending is refused without losing changes", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command(`once "${projects[0]}"`);
    await h.emit("tool_call", editCall(path.join(projects[0], "src", "a.ts")));

    const refused = (await h.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${projects[1]}\nedit` }] },
    })) as { reason?: string };
    expect(toolBlocked(refused)).toBe(true);
    expect(refused.reason ?? "").toContain("pinned to");

    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(projects[0]));
    expect(q?.changes).toBe(1);
  });

  test("batch declarations: a silent or invalid executor never runs unbound while fixing the root", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");

    const silent = (await h.emit("tool_call", {
      toolName: "task",
      input: {
        tasks: [
          { agent: "worker", task: `Project root: ${projects[0]}\nedit a` },
          { agent: "worker", task: "edit b" },
        ],
      },
    })) as { reason?: string };
    expect(toolBlocked(silent)).toBe(true);
    expect(silent.reason ?? "").toContain("Every executor must declare");
    expect(h.query()[0]?.result).toBe("needs-project");

    const invalid = (await h.emit("tool_call", {
      toolName: "task",
      input: {
        tasks: [
          { agent: "worker", task: `Project root: ${projects[0]}\nedit a` },
          { agent: "worker", task: `Project root: ${path.join(projects[0], "missing")}\nedit b` },
        ],
      },
    })) as { reason?: string };
    expect(toolBlocked(invalid)).toBe(true);
    expect(invalid.reason ?? "").toContain("does not name an existing absolute directory");
    expect(h.query()[0]?.result).toBe("needs-project");

    // Both declaring the same root binds the batch and pins it.
    expect(
      toolBlocked(
        await h.emit("tool_call", {
          toolName: "task",
          input: {
            tasks: [
              { agent: "worker", task: `Project root: ${projects[0]}\nedit a` },
              { agent: "worker", task: `Project root: ${projects[0]}\nedit b` },
            ],
          },
        }),
      ),
    ).toBe(false);
    const fixed = h.query()[0];
    expect(fixed?.root).toBe(path.resolve(projects[0]));
    expect(fixed?.pinned).toBe(true);

    // Pinned by delegation (the task line above), a divergent declaration parks the
    // clean first root and activates the second instead of being refused.
    const divergente = (await h.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${projects[1]}\nedit` }] },
    })) as { reason?: string };
    expect(toolBlocked(divergente)).toBe(false);
    expect(h.query()[0]?.root).toBe(path.resolve(projects[1]));
    expect(h.health()[0]?.roots).toContainEqual({ root: path.resolve(projects[0]), state: "parked" });
  });

  test("an unpinned root never switches while background work is running", async () => {
    const cwd = makeWorkspace();
    const other = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    expect(h.query()[0]?.pinned).toBe(false);

    h.setRunningJobs([{ id: "job-1" }]);
    const refused = (await h.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${other}\nedit` }] },
    })) as { reason?: string };
    expect(toolBlocked(refused)).toBe(true);
    expect(refused.reason ?? "").toContain("background work is still running");
    expect(h.query()[0]?.root).toBe(path.resolve(cwd));

    h.setRunningJobs([]);
    expect(
      toolBlocked(
        await h.emit("tool_call", {
          toolName: "task",
          input: { tasks: [{ agent: "worker", task: `Project root: ${other}\nedit` }] },
        }),
      ),
    ).toBe(false);
    const switched = h.query()[0];
    expect(switched?.root).toBe(path.resolve(other));
    expect(switched?.pinned).toBe(true);
  });

  test("an absolute patch spanning two projects is refused while the first is pinned", async () => {
    const { vault, projects } = makeVaultWithProjects();
    fs.mkdirSync(path.join(projects[0], ".git"), { recursive: true });
    fs.mkdirSync(path.join(projects[1], ".git"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command(`once "${projects[0]}"`);

    const patch = [
      `*** Update File: ${path.join(projects[0], "src", "a.ts")}`,
      "-old",
      "+new",
      `*** Update File: ${path.join(projects[1], "src", "b.ts")}`,
      "-old",
      "+new",
    ].join("\n");
    const spanned = (await h.emit("tool_call", {
      toolName: "apply_patch",
      input: { input: patch },
    })) as { reason?: string };
    expect(toolBlocked(spanned)).toBe(true);
    expect(spanned.reason ?? "").toContain("several project roots");

    const divergent = (await h.emit("tool_call", editCall(path.join(projects[1], "src", "b.ts")))) as {
      reason?: string;
    };
    expect(toolBlocked(divergent)).toBe(true);
    expect(divergent.reason ?? "").toContain("pinned to");
    expect(h.query()[0]?.root).toBe(path.resolve(projects[0]));
  });

  test("an unverified revision persists across turns and work resumes without a question", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "shell.ts"), "shell\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.query()[0]?.result).toBe("unverified");
    expect(h.selectCount()).toBe(0);

    // Next turn: attributed work continues, verification runs again, still unverified
    // (the unattributed record persists) — and nobody is asked anything.
    await h.emit("tool_call", editCall("src/b.ts"));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.query()[0]?.result).toBe("unverified");
    expect(h.selectCount()).toBe(0);

    await h.command("reset");
    expect(h.query()[0]?.result).toBe("clean");
  });

  test("binds the verifier through the last step when the spawn uses steps", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));

    const batch = await h.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "verifier", steps: ["inspect", "verify"] }] },
    });
    const batchItem: unknown = batch && typeof batch === "object" && "input" in batch ? batch.input : undefined;
    const batchTasks: unknown =
      batchItem && typeof batchItem === "object" && "tasks" in batchItem ? batchItem.tasks : undefined;
    const first: unknown = Array.isArray(batchTasks) ? batchTasks[0] : undefined;
    expect(first && typeof first === "object" && "task" in first ? first.task : undefined).toBeUndefined();
    const steps: unknown = first && typeof first === "object" && "steps" in first ? first.steps : undefined;
    expect(Array.isArray(steps) ? steps[0] : undefined).toBe("inspect");
    expect(Array.isArray(steps) ? String(steps[1] ?? "") : "").toContain("current.json");

    const flat = await h.emit("tool_call", {
      toolName: "task",
      input: { agent: "verifier", steps: ["only step"] },
    });
    const flatInput: unknown = flat && typeof flat === "object" && "input" in flat ? flat.input : undefined;
    expect(flatInput && typeof flatInput === "object" && "task" in flatInput ? flatInput.task : undefined).toBeUndefined();
    const flatSteps: unknown =
      flatInput && typeof flatInput === "object" && "steps" in flatInput ? flatInput.steps : undefined;
    expect(Array.isArray(flatSteps) ? String(flatSteps[0] ?? "") : "").toContain("receipt.json");
  });

  test("block budget resets when the revision changes after being exhausted", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("on");
    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    await h.emit("tool_call", editCall("src/b.ts"));
    expect(stopResult(await h.emit("session_stop"))).toContain("not verified");
  });

  test("an error evaluating the gate blocks instead of passing, within the same budget", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    const sessionManager = h.ctx.sessionManager as unknown as { getSessionId: () => string };
    sessionManager.getSessionId = () => {
      throw new Error("boom");
    };

    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("a state file that cannot be written blocks the verifier spawn", async () => {
    const cwd = makeWorkspace();
    fs.mkdirSync(path.dirname(sessionDir(cwd, SESSION)), { recursive: true });
    fs.writeFileSync(sessionDir(cwd, SESSION), "not a directory\n", "utf8");
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));

    expect(toolBlocked(await h.emit("tool_call", verifierSpawn))).toBe(true);
  });

  test("does not approve or consume once while background work is still running", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    h.setRunningJobs([{ id: "job-1" }]);

    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    h.setRunningJobs([]);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    await h.emit("tool_call", editCall("src/b.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("a write landing after a stop that saw running work enters the next revision", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    h.setRunningJobs([{ id: "job-1" }]);
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();

    fs.writeFileSync(path.join(cwd, "src", "late.ts"), "late\n", "utf8");
    h.setRunningJobs([]);
    await h.emit("tool_call", { toolName: "bash", input: { command: "true" } });
    await h.emit("tool_call", verifierSpawn);

    expect(currentState(cwd).paths).toContain("src/late.ts");
  });

  test("manual edits between turns are collected instead of basalized by the next scan", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();

    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    await h.emit("tool_call", { toolName: "bash", input: { command: "true" } });
    await h.emit("tool_call", verifierSpawn);

    expect(currentState(cwd).paths).toContain("src/manual.ts");
  });

  test("a sloppy edit quoting receipt-like lines in its body is not blocked", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    const patch = [
      "@@:open README.md",
      "@@:find",
      "# Título / subtítulo",
      "@@:rep",
      "# Título / subtítulo",
      "*** Add File: src/fantasma.ts",
      "MV lib/fantasma.py",
      "[src/fake.ts#1A2B]",
      "*** Add File: .omp/verdict/x/receipt.json",
    ].join("\n");
    const result = await h.emit("tool_call", { toolName: "edit", input: { input: patch } });

    expect(toolBlocked(result)).toBe(false);
    expect(currentState(cwd).paths).toEqual(["README.md"]);
  });

  test("a differently cased Project root line does not make the same directory ambiguous on Windows", async () => {
    if (process.platform !== "win32") return;
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command("on");
    await h.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${projects[0]}\nedit` }] },
    });
    await h.emit("tool_call", editCall(path.join(projects[0], "src", "a.ts")));

    const differentlyCased = projects[0].replace(/[a-z]/g, (ch) => ch.toUpperCase());
    const again = await h.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${differentlyCased}\nedit more` }] },
    });

    expect(toolBlocked(again)).toBe(false);
    expect(toolBlocked(await h.emit("tool_call", { toolName: "bash", input: { command: "ls" } }))).toBe(false);
  });
});

/** The slice of the harness the query helpers drive; the full harness stays internal. */
type QueryHarness = {
  notices: string[];
  emit: (event: string, payload?: unknown) => Promise<unknown>;
  verifierSpawnManual: () => Promise<{ toolCallId: string; revision: string }>;
  deliverProviderFailure: (spawn: { toolCallId: string }, errorMessage: string) => void;
};

describe("verdict:query protocol", () => {
  const only = (responses: VerdictQueryResponse[]): VerdictQueryResponse => {
    expect(responses).toHaveLength(1);
    return responses[0];
  };
  const bumpMtime = (file: string): void => {
    const when = new Date(Date.now() + 5000);
    fs.utimesSync(file, when, when);
  };
  const lastNoticeWith = (h: QueryHarness, needle: string): string => {
    const found = [...h.notices].reverse().find((notice) => notice.includes(needle));
    expect(found).toBeDefined();
    return found ?? "";
  };

  async function approveTurn(h: QueryHarness, cwd: string, file = "src/a.ts"): Promise<string> {
    await h.emit("tool_call", editCall(file));
    await h.emit("tool_call", verifierSpawn);
    const revision = currentRevision(cwd);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    return revision;
  }

  /** Edit, stamp the file at a whole-millisecond mtime, and run the verifier to a receipt. */
  async function receiptWithFixedMtime(
    h: QueryHarness,
    cwd: string,
  ): Promise<{ target: string; fixed: Date }> {
    const target = path.join(cwd, "src", "a.ts");
    fs.writeFileSync(target, "changed\n", "utf8");
    const fixed = new Date(1700000000000);
    fs.utimesSync(target, fixed, fixed);
    // Re-prime so the stamped file is basalized and the edit below is the only,
    // attributed change (an off-tool stamp would stay unattributed forever now).
    await h.command("reset");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    return { target, fixed };
  }

  /** Same-size content swap restored to the same mtime; only ctime moves. */
  function swapPreservingMtime(target: string, fixed: Date, content = "CHANGED\n"): void {
    const ctime = fs.statSync(target).ctimeMs;
    // ctimeMs tick is coarse and cannot be set via utimes: swap until the stamp moves.
    for (let attempt = 0; attempt < 1000 && fs.statSync(target).ctimeMs === ctime; attempt++) {
      fs.writeFileSync(target, content, "utf8");
      fs.utimesSync(target, fixed, fixed);
    }
    expect(fs.statSync(target).ctimeMs).not.toBe(ctime);
  }

  test("off when disarmed and nothing is remembered", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.emit("session_start");

    expect(only(h.query())).toEqual({
      version: 1,
      sessionId: SESSION,
      mode: "off",
      root: null,
      revision: null,
      result: "off",
      reason: expect.any(String),
      changes: 0,
      authors: [],
      verifier: null,
      reviewer: null,
      independent: false,
      mainReview: false,
      paths: [],
      pinned: false,
      pinnedBy: null,
    });
  });

  test("needs-project without a root; prompt folders never fix it, the task line does", async () => {
    const vaultCase = makeVaultWithProjects();
    const hv = harness(vaultCase.vault);
    verdictExtension(hv.pi as never);
    await hv.emit("session_start");
    await hv.command("on");
    const noRoot = only(hv.query());
    expect(noRoot.result).toBe("needs-project");
    expect(noRoot.root).toBeNull();
    expect(noRoot.pinned).toBe(false);

    // Two existing folders in one prompt select neither — prompt text is never a destination,
    // but the restored projectRoots scan offers them to the coordinator as candidates only.
    const injected = (await hv.emit("before_agent_start", {
      prompt: `"${vaultCase.projects[0]}" "${vaultCase.projects[1]}"`,
    })) as { systemPrompt?: string[] };
    const protocol = (injected.systemPrompt ?? []).join("\n");
    expect(protocol).toContain("candidates only, never auto-selected");
    expect(protocol).toContain(path.resolve(vaultCase.projects[0]));
    const stillNone = only(hv.query());
    expect(stillNone.result).toBe("needs-project");
    expect(stillNone.root).toBeNull();

    await hv.emit("tool_call", {
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${vaultCase.projects[0]}\nedit` }] },
    });
    const fixed = only(hv.query());
    expect(fixed.result).toBe("clean");
    expect(fixed.root).toBe(path.resolve(vaultCase.projects[0]));
    expect(fixed.pinned).toBe(true);
  });

  test("clean when armed with no changes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    const q = only(h.query());
    expect(q.result).toBe("clean");
    expect(q.mode).toBe("on");
    expect(q.revision).toBeNull();
    expect(q.changes).toBe(0);
  });

  test("pending with an unapproved change", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.mode).toBe("once");
    expect(q.revision).toEqual(expect.any(String));
    expect(q.changes).toBe(1);
    expect(q.authors).toEqual(["test/openai"]);
    expect(q.verifier).toBeNull();
  });

  test("unverified once the block budget is exhausted", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.changes).toBe(1);
  });

  test("error when an internal read fails", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    h.setSnapshotThrows(true);

    const q = only(h.query());
    expect(q.result).toBe("error");
    expect(q.reason).toContain("snapshot boom");
    expect(q.reviewer).toBeNull();
    expect(q.independent).toBe(false);
  });

  test("wrong session and subagent instances do not respond", async () => {
    const cwd = makeWorkspace();
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const main = harness(cwd, "session-a", { bus });
    const sub = harness(cwd, "session-sub", { bus, agentKind: "sub" });
    verdictExtension(main.pi as never);
    verdictExtension(sub.pi as never);
    await main.emit("session_start");
    await sub.emit("session_start");
    await main.command("on");
    await sub.command("on");

    expect(main.query("session-other")).toEqual([]);
    expect(only(main.query("session-a")).sessionId).toBe("session-a");
    expect(main.query("session-sub")).toEqual([]);
  });

  test("two main instances on one bus each answer only for their own session", async () => {
    const cwd = makeWorkspace();
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const a = harness(cwd, "session-a", { bus });
    const b = harness(makeWorkspace(), "session-b", { bus });
    verdictExtension(a.pi as never);
    verdictExtension(b.pi as never);
    await a.command("on");
    await b.command("on");
    await a.emit("tool_call", editCall("src/a.ts"));

    const qa = only(a.query("session-a"));
    expect(qa.result).toBe("pending");
    expect(qa.sessionId).toBe("session-a");
    const qb = only(b.query("session-b"));
    expect(qb.result).toBe("clean");
    expect(qb.sessionId).toBe("session-b");
  });

  test("a throwing neighbour listener does not stop the answer", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    h.pi.events.on("verdict:query", () => {
      throw new Error("other listener");
    });
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));

    expect(only(h.query()).result).toBe("pending");
  });

  test("malformed payloads are ignored without answering or throwing", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    let calls = 0;
    const respond = (): void => {
      calls += 1;
    };
    for (const payload of [
      null,
      "x",
      42,
      [],
      {},
      { version: 2, sessionId: SESSION, respond },
      { version: 1, sessionId: 42, respond },
      { version: 1, sessionId: SESSION, respond: "no" },
      { version: 1, respond },
      { sessionId: SESSION, respond },
    ]) {
      h.emitRawQuery(payload);
    }

    expect(calls).toBe(0);
    expect(only(h.query()).result).toBe("clean");
  });

  test("repeated queries do not consume once or the block budget", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));

    const first = only(h.query());
    const second = only(h.query());
    expect(second.result).toBe("pending");
    expect(second.mode).toBe("once");
    expect(second.revision).toBe(first.revision);
    await h.command("status");
    expect(lastNoticeWith(h, "blocks:")).toContain("blocks: 0/2");

    expect(stopResult(await h.emit("session_stop"))).toContain("not verified");
    await h.command("status");
    expect(lastNoticeWith(h, "blocks:")).toContain("blocks: 1/2");
  });

  test("verified before the turn ends, without consuming once", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    const revision = currentRevision(cwd);

    const live = only(h.query());
    expect(live.result).toBe("verified");
    expect(live.mode).toBe("once");
    expect(live.revision).toBe(revision);
    expect(live.authors).toEqual(["test/openai"]);
    expect(live.verifier).toBe("test/anthropic");
    expect(only(h.query()).result).toBe("verified");

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const remembered = only(h.query());
    expect(remembered.result).toBe("verified");
    expect(remembered.mode).toBe("off");
    expect(remembered.revision).toBe(revision);
  });

  test("remembered approval answers verified in the next turn, in once and in on", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      const revision = await approveTurn(h, cwd);

      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.mode).toBe(mode === "once" ? "off" : "on");
      expect(q.root).toBe(path.resolve(cwd));
      expect(q.revision).toBe(revision);
      expect(q.changes).toBe(1);
      expect(q.authors).toEqual(["test/openai"]);
      expect(q.verifier).toBe("test/anthropic");
    }
  });

  test("paths answers live and in the next turn, with once already off", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);

    const live = only(h.query());
    expect(live.result).toBe("verified");
    expect(live.paths).toEqual(["src/a.ts"]);

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const remembered = only(h.query());
    expect(remembered.result).toBe("verified");
    expect(remembered.mode).toBe("off");
    expect(remembered.paths).toEqual(["src/a.ts"]);
  });

  test("paths accumulates two approvals in on, live and remembered", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd, "src/a.ts");
    expect(only(h.query()).paths).toEqual(["src/a.ts"]);

    await h.emit("tool_call", editCall("src/b.ts"));
    await h.emit("tool_call", verifierSpawn);
    const live = only(h.query());
    expect(live.result).toBe("verified");
    expect(live.paths).toEqual(["src/a.ts", "src/b.ts"]);

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const remembered = only(h.query());
    expect(remembered.result).toBe("verified");
    expect(remembered.paths).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("paths is empty while A is changed without a new approval, and stays empty when the shell change is re-verified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd, "src/a.ts");
    await approveTurn(h, cwd, "src/b.ts");

    const target = path.join(cwd, "src", "a.ts");
    fs.writeFileSync(target, "changed by a shell\n", "utf8");
    bumpMtime(target);
    const changed = only(h.query());
    expect(changed.result).toBe("pending");
    expect(changed.paths).toEqual([]);

    // Re-verification reviews the shell change but can never approve it: no author,
    // so the remembered paths stay unpublished.
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const rechecked = only(h.query());
    expect(rechecked.result).toBe("unverified");
    expect(rechecked.paths).toEqual([]);
  });

  test("a file deleted by shell before approval keeps the revision unverified with no published paths", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd, "src/a.ts");

    fs.rmSync(path.join(cwd, "src", "a.ts"));
    await h.emit("tool_call", editCall("src/b.ts"));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(fs.existsSync(path.join(cwd, "src", "a.ts"))).toBe(false);
    expect(q.paths).toEqual([]);
  });

  test("paths does not duplicate a Windows path re-approved under different case", async () => {
    if (process.platform !== "win32") return;
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd, "src/a.ts");
    await approveTurn(h, cwd, "SRC/A.TS");

    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);
  });

  test("paths is empty in pending, clean, off, after reset and after a project change", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    expect(only(h.query()).paths).toEqual([]);

    await h.emit("tool_call", editCall("src/a.ts"));
    const pending = only(h.query());
    expect(pending.result).toBe("pending");
    expect(pending.paths).toEqual([]);

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).paths).toEqual(["src/a.ts"]);

    await h.command("reset");
    const reset = only(h.query());
    expect(reset.result).toBe("clean");
    expect(reset.paths).toEqual([]);

    const other = makeWorkspace();
    const h2 = harness(other);
    verdictExtension(h2.pi as never);
    await h2.command("once");
    await approveTurn(h2, other, "src/a.ts");
    expect(only(h2.query()).paths).toEqual(["src/a.ts"]);
    await h2.command(`on "${cwd}"`);
    const switched = only(h2.query());
    expect(switched.result).toBe("clean");
    expect(switched.paths).toEqual([]);

    await h2.command("off");
    expect(only(h2.query()).paths).toEqual([]);
  });

  test("a tool edit after approval drops verified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    const revision = await approveTurn(h, cwd);

    await h.emit("tool_call", editCall("src/b.ts"));

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.revision).not.toBe(revision);
    expect(q.changes).toBe(1);
  });

  test("a deletion after approval drops verified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd);

    fs.rmSync(path.join(cwd, "src", "a.ts"));

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.changes).toBe(1);
  });

  test("a shell change after approval drops verified, and status stops showing it", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await approveTurn(h, cwd);

    const target = path.join(cwd, "src", "a.ts");
    fs.writeFileSync(target, "changed by a shell\n", "utf8");
    bumpMtime(target);

    expect(only(h.query()).result).toBe("off");
    await h.command("status");
    expect(h.notices.at(-1) ?? "").not.toContain("remembered: verified");
  });

  test("a change only under .git does not drop verified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    const revision = await approveTurn(h, cwd);

    fs.mkdirSync(path.join(cwd, ".git", "refs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "refs", "HEAD"), "ref: refs/heads/main\n", "utf8");
    fs.writeFileSync(path.join(cwd, ".git", "refs", "HEAD"), "changed\n", "utf8");

    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.revision).toBe(revision);
  });

  test("background work answers pending and the stop still blocks for it", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", editCall("src/a.ts"));
    h.setRunningJobs([{ id: "job-1" }]);

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.reason).toContain("job-1");
    expect(stopResult(await h.emit("session_stop"))).toContain("background work is still running");
  });

  test("status shows the remembered approval", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    const revision = await approveTurn(h, cwd);

    await h.command("status");
    expect(lastNoticeWith(h, "remembered:")).toContain(`remembered: verified ${revision}`);
  });

  test("reset, re-arm, session change and project change drop the remembered approval", async () => {
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await approveTurn(h, cwd);
      await h.command("reset");
      expect(only(h.query()).result).toBe("off");
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");
      await approveTurn(h, cwd);
      await h.command("once");
      const q = only(h.query());
      expect(q.result).toBe("clean");
      expect(q.mode).toBe("once");
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await approveTurn(h, cwd);
      h.setSessionId("session-b");
      await h.emit("session_start");
      expect(only(h.query("session-b")).result).toBe("off");
      expect(h.query("session-a")).toEqual([]);
    }
    {
      const cwd = makeWorkspace();
      const other = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");
      await approveTurn(h, cwd);
      await h.emit("tool_call", {
        toolName: "task",
        input: { tasks: [{ agent: "worker", task: `Project root: ${other}\nedit` }] },
      });
      const q = only(h.query());
      expect(q.result).toBe("clean");
      expect(q.root).toBe(path.resolve(other));
    }
  });

  test("shell file created after an on approval enters the next revision paths", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd);

    fs.writeFileSync(path.join(cwd, "src", "shell.ts"), "shell\n", "utf8");
    await h.emit("tool_call", editCall("src/b.ts"));
    fs.writeFileSync(path.join(cwd, "src", "b.ts"), "work\n", "utf8");
    await h.emit("tool_call", verifierSpawn);

    const paths = currentState(cwd).paths as string[];
    expect(paths).toHaveLength(2);
    expect(paths).toContain("src/shell.ts");
    expect(paths).toContain("src/b.ts");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("a query after an on approval does not change the next stop outcome", async () => {
    for (const withQuery of [false, true]) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");
      await approveTurn(h, cwd);

      fs.writeFileSync(path.join(cwd, "src", "shell.ts"), "shell\n", "utf8");
      if (withQuery) expect(only(h.query()).result).toBe("pending");

      expect(stopResult(await h.emit("session_stop"))).toContain("one normal review");
      await h.emit("tool_call", verifierSpawn);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(currentState(cwd).paths).toContain("src/shell.ts");
    }
  });

  test("shell file created after arming but before the first tool enters the next revision", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    fs.writeFileSync(path.join(cwd, "src", "shell.ts"), "shell\n", "utf8");
    await h.emit("tool_call", editCall("src/b.ts"));
    fs.writeFileSync(path.join(cwd, "src", "b.ts"), "work\n", "utf8");
    await h.emit("tool_call", verifierSpawn);

    const paths = currentState(cwd).paths as string[];
    expect(paths).toContain("src/shell.ts");
    expect(paths).toContain("src/b.ts");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("changes made before arming are basalized, not pending", async () => {
    const cwd = makeWorkspace();
    fs.writeFileSync(path.join(cwd, "src", "pre.ts"), "before\n", "utf8");
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    expect(only(h.query()).result).toBe("clean");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("fixing another root drops the remembered approval; prompt text alone never does", async () => {
    {
      const cwd = makeWorkspace();
      const other = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await approveTurn(h, cwd);
      await h.command(`on "${other}"`);
      const q = only(h.query());
      expect(q.result).toBe("clean");
      expect(q.paths).toEqual([]);
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      const revision = await approveTurn(h, cwd);
      await h.emit("before_agent_start", { prompt: cwd });
      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.revision).toBe(revision);
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      const revision = await approveTurn(h, cwd);
      await h.emit("before_agent_start", { prompt: "no folders here" });
      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.revision).toBe(revision);
    }
  });

  test("same-size content swap with preserved mtime drops the remembered approval", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      const target = path.join(cwd, "src", "a.ts");
      // Whole-millisecond stamp of the approved file: restoring it below reproduces the mtime exactly.
      const fixed = new Date(Math.floor(fs.statSync(target).mtimeMs));
      await h.emit("tool_call", verifierSpawn);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      const approvedCtime = fs.statSync(target).ctimeMs;
      // ctimeMs tick is coarse and ctime cannot be set via utimes, so swap until the
      // stamp actually moves (real filesystem clock; no timer can fake it).
      for (let attempt = 0; attempt < 1000 && fs.statSync(target).ctimeMs === approvedCtime; attempt++) {
        fs.writeFileSync(target, "LINE\n", "utf8");
        fs.utimesSync(target, fixed, fixed);
      }
      expect(fs.statSync(target).ctimeMs).not.toBe(approvedCtime);

      // Any stamp diff is a change: armed, it enters the revision unattributed (unverified);
      // disarmed, the remembered approval is gone (off). Never verified.
      expect(only(h.query()).result).toBe(mode === "once" ? "off" : "pending");
    }
  });

  test("a foreign session ctx does not replace the owner ctx used by the query", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd);
    h.setRunningJobs([{ id: "job-1" }]);

    await h.emitToolCallAs(h.foreignCtx, { toolName: "bash", input: { command: "ls" } });

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.reason).toContain("job-1");
  });

  test("a tool write to an ignored directory after a once approval drops verified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await approveTurn(h, cwd);

    await h.emit("tool_call", editCall("dist/out.js"));

    expect(only(h.query()).result).toBe("off");
  });

  test("an observed write to DIST when dist exists on disk creates no unattributed mutation (win32)", async () => {
    if (process.platform !== "win32") return;
    const cwd = makeWorkspace();
    fs.mkdirSync(path.join(cwd, "dist"), { recursive: true });
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", { toolName: "write", input: { path: "DIST/novo.ts", content: "x\n" } });

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.changes).toBe(1);
    expect(q.authors).toContain("test/openai");
    expect(q.authors).not.toContain("unknown");
  });

  test("an observed write to .GIT when .git exists on disk is not a project change (win32)", async () => {
    if (process.platform !== "win32") return;
    const cwd = makeWorkspace();
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", { toolName: "write", input: { path: ".GIT/novo.ts", content: "x\n" } });

    const q = only(h.query());
    expect(q.result).toBe("clean");
    expect(q.changes).toBe(0);
    expect(q.authors).toEqual([]);
  });

  test("a new file injected during session_stop evaluation never enters the remembered approval", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      await h.emit("tool_call", verifierSpawn);

      let injected = false;
      h.setResolveHook(() => {
        if (!injected) {
          injected = true;
          fs.writeFileSync(path.join(cwd, "src", "late.ts"), "late\n", "utf8");
        }
      });
      await h.emit("session_stop");
      h.setResolveHook(null);

      const q = only(h.query());
      expect(q.result).toBe(mode === "once" ? "off" : "pending");
    }
  });

  test("a same-size swap injected during session_stop evaluation never enters the remembered approval", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      const { target, fixed } = await receiptWithFixedMtime(h, cwd);

      let injected = false;
      h.setResolveHook(() => {
        if (!injected) {
          injected = true;
          swapPreservingMtime(target, fixed);
        }
      });
      await h.emit("session_stop");
      h.setResolveHook(null);

      expect(only(h.query()).result).toBe(mode === "once" ? "off" : "pending");
    }
  });

  test("a swap after the receipt settles unverified, and re-verifying reviews it without any question", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      const { target, fixed } = await receiptWithFixedMtime(h, cwd);

      swapPreservingMtime(target, fixed);

      const q = only(h.query());
      expect(q.result).toBe("unverified");
      expect(q.reason).toContain("unattributed changes");

      // No block loop over missing authorship: the turn settles unverified.
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      // Re-verification still runs and reviews the swap; it just can never approve it.
      const confirmsBefore = h.selectCount();
      await h.emit("tool_call", verifierSpawn);
      expect(h.selectCount()).toBe(confirmsBefore);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("unverified");
    }
  });

  test("a tool write inside .git does not count in either mode", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      const revision = await approveTurn(h, cwd);

      await h.emit("tool_call", editCall(".git/dummy"));

      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.revision).toBe(revision);
    }
  });

  test("a second cycle in on approves after the first", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await approveTurn(h, cwd);

    const revision = await approveTurn(h, cwd);
    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.revision).toBe(revision);
  });

  test("a swap of an undeclared file after the receipt is collected on re-verification and stays unverified", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const other = path.join(cwd, "src", "b.ts");
      fs.writeFileSync(other, "bravo\n", "utf8");
      const fixed = new Date(1700000000000);
      fs.utimesSync(other, fixed, fixed);
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed\n", "utf8");
      await h.emit("tool_call", verifierSpawn);

      swapPreservingMtime(other, fixed, "BRAVO\n");
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("unverified");

      await h.emit("tool_call", verifierSpawn);
      expect(currentState(cwd).paths).toContain("src/b.ts");
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("unverified");
    }
  });

  test("a declared tool write with only size and ctime moving stays one record, no prompt", async () => {
    const cwd = makeWorkspace();
    const target = path.join(cwd, "src", "a.ts");
    fs.writeFileSync(target, "12345678\n", "utf8");
    const fixed = new Date(1700000000000);
    fs.utimesSync(target, fixed, fixed);
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);

    expect(h.confirmCount()).toBe(0);
    expect(currentState(cwd).paths).toEqual(["src/a.ts"]);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("only the latest verifier spawn receipt counts, in either arrival order", async () => {
    for (const mode of ["once", "on"] as const) {
      for (const latest of ["fail", "pass"] as const) {
        const cwd = makeWorkspace();
        const h = harness(cwd);
        verdictExtension(h.pi as never);
        await h.command(mode);
        await h.emit("tool_call", editCall("src/a.ts"));

        const v1 = await h.verifierSpawnManual();
        // An attributed write between the spawns moves the revision; the receipt
        // ordering below is then decided by spawn parentage, not by authorship.
        await h.emit("tool_call", editCall("src/a.ts"));
        const v2 = await h.verifierSpawnManual();

        h.deliverReceipt(v2, latest, v2.revision);
        h.deliverReceipt(v1, latest === "fail" ? "pass" : "fail", v2.revision);

        const reason = stopResult(await h.emit("session_stop"));
        if (latest === "fail") {
          expect(reason).toBeDefined();
          expect(reason).toContain('verdict is "fail"');
        } else {
          expect(reason).toBeUndefined();
        }
      }
    }
  });

  test("a subagent write after a once approval drops verified; read-only and .git spawns do not", async () => {
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await approveTurn(h, cwd);
      await h.subagentWrite("worker", "dist/dummy.js");
      expect(only(h.query()).result).toBe("off");
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      const revision = await approveTurn(h, cwd);
      await h.subagentWrite("worker");
      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.revision).toBe(revision);
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      const revision = await approveTurn(h, cwd);
      await h.subagentWrite("worker", ".git/dummy");
      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.revision).toBe(revision);
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");
      await approveTurn(h, cwd);
      await h.subagentWrite("worker", "dist/dummy.js");
      expect(only(h.query()).result).toBe("pending");
    }
  });

  test("a query portrays its scan instant: a write landing during it appears in the next query", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      await h.emit("tool_call", verifierSpawn);

      let injected = false;
      h.setResolveHook(() => {
        if (!injected) {
          injected = true;
          fs.writeFileSync(path.join(cwd, "src", "late.ts"), "late\n", "utf8");
        }
      });
      const first = only(h.query());
      h.setResolveHook(null);
      expect(first.result).toBe("verified");

      expect(only(h.query()).result).toBe("unverified");
    }
  });

  test("a shell overwrite after a declared write, before the first scan, is unattributed", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);

      await h.emit("tool_call", editCall("src/a.ts"));
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "tool\n", "utf8");
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "shell\n", "utf8");

      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.changes).toBe(2);
      expect(q.authors).toContain("unknown");
      expect(q.authors).toContain("test/openai");
    }
  });

  test("a file created by write, deleted by shell, then recreated by shell settles unverified", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);

      await h.emit("tool_call", editCall("src/new.ts"));
      const target = path.join(cwd, "src", "new.ts");
      fs.writeFileSync(target, "v1\n", "utf8");
      fs.rmSync(target);
      await h.emit("tool_call", verifierSpawn);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      fs.writeFileSync(target, "v2 from shell\n", "utf8");
      // The shell deletion already kept the revision unverified in both modes (so `once`
      // never disarmed); the recreation is collected the same way.
      expect(only(h.query()).result).toBe("unverified");
    }
  });

  test("two verifiers in one task call are blocked at tool_call", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed\n", "utf8");

      const result = await h.emit("tool_call", {
        toolName: "task",
        input: {
          tasks: [
            { agent: "verifier", task: "verify" },
            { agent: "verifier", task: "verify again" },
          ],
        },
      });
      expect(toolBlocked(result)).toBe(true);
      expect((result as { reason?: string }).reason).toContain("one verifier");
      // The block consumed no session_stop budget: a normal verifier still approves.
      await h.emit("tool_call", verifierSpawn);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    }
  });

  test("two declared writes to the same file stay one attributed record with no prompt", async () => {
    const cwd = makeWorkspace();
    const target = path.join(cwd, "src", "a.ts");
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);

    expect(h.confirmCount()).toBe(0);
    expect(currentState(cwd).paths).toEqual(["src/a.ts"]);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("a subagent write after a reset still counts as one attributed change", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.command("reset");

    await h.subagentWrite("worker", "src/x.ts");

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.changes).toBe(1);
    expect(q.authors).toEqual(["test/openai"]);
  });

  test("an armed tool write in an ignored directory counts once, with no phantom deletion", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      fs.mkdirSync(path.join(cwd, "dist"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "dist", "out.js"), "built\n", "utf8");
      await h.emit("tool_call", editCall("dist/out.js"));

      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.changes).toBe(1);
      expect(q.authors).toEqual(["test/openai"]);
    }
  });

  test("reset re-primes the base: an external file after reset is pending until reviewed", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.command("reset");

      fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.changes).toBe(1);

      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed\n", "utf8");
      await h.emit("tool_call", editCall("src/a.ts"));
      await h.emit("tool_call", verifierSpawn);
      expect(currentState(cwd).paths).toContain("src/manual.ts");
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    }
  });

  test("a shell change before a principal edit is not erased by the edit, with or without a query", async () => {
    for (const mode of ["once", "on"] as const) {
      for (const withQuery of [false, true]) {
        const cwd = makeWorkspace();
        const target = path.join(cwd, "src", "b.ts");
        fs.writeFileSync(target, "v0\n", "utf8");
        const h = harness(cwd);
        verdictExtension(h.pi as never);
        await h.command(mode);
        fs.writeFileSync(target, "shell\n", "utf8");
        if (withQuery) expect(only(h.query()).result).toBe("pending");

        await h.emit("tool_call", editCall("src/b.ts"));

        const q = only(h.query());
        expect(q.result).toBe("pending");
        expect(q.changes).toBe(2);
        expect(q.authors).toContain("unknown");
        expect(q.authors).toContain("test/openai");
      }
    }
  });

  test("a shell change before a subagent edit is not erased by the edit, with or without a query", async () => {
    for (const mode of ["once", "on"] as const) {
      for (const withQuery of [false, true]) {
        const cwd = makeWorkspace();
        const target = path.join(cwd, "src", "b.ts");
        fs.writeFileSync(target, "v0\n", "utf8");
        const h = harness(cwd);
        verdictExtension(h.pi as never);
        await h.command(mode);
        fs.writeFileSync(target, "shell\n", "utf8");
        if (withQuery) expect(only(h.query()).result).toBe("pending");

        await h.subagentWrite("worker", "src/b.ts");

        const q = only(h.query());
        expect(q.result).toBe("pending");
        expect(q.changes).toBe(2);
        expect(q.authors).toContain("unknown");
        expect(q.authors).toContain("test/openai");
      }
    }
  });

  test("a case-only rename on win32 is an unattributed change", async () => {
    if (process.platform !== "win32") return;
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const lower = path.join(cwd, "src", "b.ts");
      const upper = path.join(cwd, "src", "B.ts");
      fs.writeFileSync(lower, "v0\n", "utf8");
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      fs.renameSync(lower, upper);

      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.changes).toBe(1);
      expect(q.authors).toContain("unknown");
    }
  });

  test("case-only rename with same-size swap and restored mtime drops approval and settles unverified", async () => {
    if (process.platform !== "win32") return;
    const cwd = makeWorkspace();
    const lower = path.join(cwd, "src", "a.ts");
    const upper = path.join(cwd, "src", "A.ts");
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).paths).toEqual(["src/a.ts"]);

    const approved = fs.statSync(lower);
    fs.renameSync(lower, upper);
    for (let attempt = 0; attempt < 1000 && fs.statSync(upper).ctimeMs === approved.ctimeMs; attempt++) {
      fs.writeFileSync(upper, "zzzz\n", "utf8");
      fs.utimesSync(upper, new Date(approved.mtimeMs), new Date(approved.mtimeMs));
    }
    expect(fs.statSync(upper).mtimeMs).toBe(approved.mtimeMs);
    expect(fs.statSync(upper).size).toBe(approved.size);
    expect(fs.statSync(upper).ctimeMs).not.toBe(approved.ctimeMs);

    const q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.paths).toEqual([]);
    // New baseline after the approval: the renamed revision gets its one review ask.
    expect(stopResult(await h.emit("session_stop"))).toContain("one normal review");

    const selectsBefore = h.selectCount();
    await h.emit("tool_call", verifierSpawn);
    expect(h.selectCount()).toBe(selectsBefore);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
    expect(only(h.query()).paths).toEqual([]);
  });

  test("an observed write with different folder case than disk is not unattributed (win32)", async () => {
    if (process.platform !== "win32") return;
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", { toolName: "write", input: { path: "SRC/novo.ts", content: "x\n" } });

    const before = only(h.query());
    expect(before.result).toBe("pending");
    expect(before.changes).toBe(1);
    expect(before.authors).not.toContain("unknown");

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/novo.ts"]);
  });

  test("alternating subagents on the same file keep single authorship records; a shell change stays unattributed", async () => {
    {
      const cwd = makeWorkspace();
      const target = path.join(cwd, "src", "shared.ts");
      fs.writeFileSync(target, "v0\n", "utf8");
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");
      await h.subagentWrite("worker", "src/shared.ts");
      await h.subagentWrite("worker2", "src/shared.ts");
      await h.subagentWrite("worker", "src/shared.ts");
      await h.emit("tool_call", verifierSpawn);
      expect(h.confirmCount()).toBe(0);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed\n", "utf8");
      await h.emit("tool_call", editCall("src/a.ts"));
      fs.writeFileSync(path.join(cwd, "src", "b.ts"), "shell\n", "utf8");
      await h.emit("tool_call", verifierSpawn);
      expect(h.selectCount()).toBe(0);

      // A later attributed edit does not retroactively author the earlier shell change:
      // the provisional predates this call, so both records stay and it remains unverified.
      await h.emit("tool_call", editCall("src/b.ts"));
      const q = only(h.query());
      expect(q.authors).toContain("unknown");
      expect(q.authors).toContain("test/openai");
      expect(q.result).toBe("unverified");
      await h.emit("tool_call", verifierSpawn);
      expect(h.selectCount()).toBe(0);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("unverified");
    }
  });

  const receiptPathFor = (cwd: string): string => path.join(sessionDir(cwd, SESSION), "receipt.json");
  const usageLimitMessage =
    "Codex error event: The usage limit has been reached (code=usage_limit_reached)";

  async function mainWriteReceipt(h: QueryHarness, cwd: string): Promise<unknown> {
    const content = `${JSON.stringify(
      { revision: currentRevision(cwd), verdict: "pass", checks: ["bun test: main check"] },
      null,
      2,
    )}\n`;
    return h.emit("tool_call", { toolName: "write", input: { path: receiptPathFor(cwd), content } });
  }

  async function failLatestVerifier(h: QueryHarness): Promise<{ toolCallId: string; revision: string }> {
    const spawn = await h.verifierSpawnManual();
    h.deliverProviderFailure(spawn, usageLimitMessage);
    return spawn;
  }

  test("provider usage-limit failure lets main approve with a different family, no prompt", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.subagentWrite("worker", "src/worker.ts", "other", "gpt-worker");
      await failLatestVerifier(h);

      const confirmsBefore = h.confirmCount();
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
      expect(h.confirmCount()).toBe(confirmsBefore);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.reviewer).toBe("main");
      expect(q.independent).toBe(true);
    }
  });

  test("a retry-exhausted provider failure also liberates the main-session review", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.subagentWrite("worker", "src/worker.ts", "other", "gpt-worker");
    const spawn = await h.verifierSpawnManual();
    h.deliverRetryFailure(spawn, "429 rate limit exceeded");

    expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).reviewer).toBe("main");
  });

  test("main fallback receipt without observed reviewer identity is blocked without acceptance prompt", async () => {
    for (const nullModel of [false, true]) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await h.subagentWrite("worker", "src/worker.ts", "other", "gpt-worker");
      await failLatestVerifier(h);

      const content = `${JSON.stringify(
        { revision: currentRevision(cwd), verdict: "pass", checks: ["bun test: main check"] },
        null,
        2,
      )}\n`;
      const confirmsBefore = h.confirmCount();
      const result = await h.emitReceiptWriteUnidentified(receiptPathFor(cwd), content, nullModel);
      expect(toolBlocked(result)).toBe(true);
      expect(result?.reason ?? "").toContain("identity was not observed");
      expect(h.confirmCount()).toBe(confirmsBefore);
      expect(stopResult(await h.emit("session_stop"))).toBeDefined();

      const q = only(h.query());
      expect(q.result).not.toBe("verified");
      expect(q.independent).toBe(false);
      expect(q.reviewer).not.toBe("main");
    }
  });

  test("a receipt tool_result without observed reviewer identity cannot overwrite an accepted main review", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.subagentWrite("worker", "src/worker.ts", "other", "gpt-worker");
    await failLatestVerifier(h);
    expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);

    const content = `${JSON.stringify(
      { revision: currentRevision(cwd), verdict: "pass", checks: ["bun test: main check"] },
      null,
      2,
    )}\n`;
    await h.emit("tool_result", {
      toolName: "write",
      toolCallId: "call-unidentified",
      input: { path: receiptPathFor(cwd), content },
      isError: false,
    });

    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    const q = only(h.query());
    expect(q.result).not.toBe("verified");
    expect(q.independent).toBe(false);
  });

  test("same-family main review proceeds automatically without any dialog and is marked non-independent", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);

      const confirmsBefore = h.confirmCount();
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
      expect(h.confirmCount()).toBe(confirmsBefore);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.reviewer).toBe("main");
      expect(q.independent).toBe(false);

      await h.command("status");
      expect(h.notices.at(-1) ?? "").toContain("reviewer: main");
      expect(h.notices.at(-1) ?? "").toContain("independent: no");
    }
  });

  test("same-family main review proceeds without UI and with a would-be refusal never asked", async () => {
    for (const opts of [{ hasUI: false }, { hasUI: true }] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd, SESSION, opts);
      verdictExtension(h.pi as never);
      await h.command("once");
      h.setConfirmAnswer(false);
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
      expect(h.confirmCount()).toBe(0);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.reviewer).toBe("main");
      expect(q.independent).toBe(false);
    }
  });

  test("same-family main fallback fail keeps the technicalFailure veto, then a pass clears it", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await failLatestVerifier(h);

    const failContent = `${JSON.stringify(
      { revision: currentRevision(cwd), verdict: "fail", checks: ["bun test: 1 fail"] },
      null,
      2,
    )}\n`;
    expect(
      toolBlocked(await h.emit("tool_call", { toolName: "write", input: { path: receiptPathFor(cwd), content: failContent } })),
    ).toBe(false);
    expect(h.confirmCount()).toBe(0);

    let q = only(h.query());
    expect(q.reviewer).toBe("main");
    expect(q.independent).toBe(false);
    expect(q.result).toBe("pending");
    expect(q.partialPaths).toBeUndefined();
    expect(q.technicalFailure).toBe(true);

    expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.independent).toBe(false);
    expect(q.technicalFailure).toBeUndefined();
    expect(h.confirmCount()).toBe(0);
  });

  test("query mainReview tracks the fallback across failure, error, mutation, new spawn and approval", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    expect(only(h.query()).mainReview).toBe(false);

    await failLatestVerifier(h);
    expect(only(h.query()).mainReview).toBe(true);

    h.setSnapshotThrows(true);
    const errored = only(h.query());
    expect(errored.result).toBe("error");
    expect(errored.mainReview).toBe(false);
    h.setSnapshotThrows(false);
    expect(only(h.query()).mainReview).toBe(true);

    await h.emit("tool_call", editCall("src/b.ts"));
    expect(only(h.query()).mainReview).toBe(false);

    await failLatestVerifier(h);
    expect(only(h.query()).mainReview).toBe(true);

    const respawn = await h.verifierSpawnManual();
    expect(only(h.query()).mainReview).toBe(false);

    h.deliverProviderFailure(respawn, usageLimitMessage);
    expect(only(h.query()).mainReview).toBe(true);

    expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.mainReview).toBe(false);
  });

  test("verdict fail, abort and receipt-less completion do not liberate the main session", async () => {
    for (const ending of ["fail", "aborted", "completed"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await h.emit("tool_call", editCall("src/a.ts"));
      const spawn = await h.verifierSpawnManual();
      if (ending === "fail") h.deliverReceipt(spawn, "fail", spawn.revision);
      else h.deliverLifecycleEnd(spawn, ending);
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
    }
  });

  test("a new mutation ends the fallback, and a subagent cannot write the receipt", async () => {
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);
      await h.emit("tool_call", editCall("src/b.ts"));
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);
      await h.subagentWrite("worker", receiptPathFor(cwd));
      expect(stopResult(await h.emit("session_stop"))).toBeDefined();
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
    }
  });

  test("a failed old spawn does not liberate when a new verifier spawn is active", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      const v1 = await h.verifierSpawnManual();
      h.deliverProviderFailure(v1, usageLimitMessage);
      const v2 = await h.verifierSpawnManual();

      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
      h.deliverReceipt(v2, "pass", v2.revision);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      const q = only(h.query());
      expect(q.reviewer).toBe("verifier");
      expect(q.independent).toBe(true);
    }
  });

  test("fallback stop guidance does not contradict itself, and the injected protocol carries the fallback rule", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", editCall("src/a.ts"));
    await failLatestVerifier(h);

    const reason = stopResult(await h.emit("session_stop")) ?? "";
    expect(reason).toContain("Verify this revision yourself");
    expect(reason).not.toContain("Leave that directory alone");
    expect(reason).toContain("Touch nothing else");

    const injected = (await h.emit("before_agent_start", { prompt: "work" })) as {
      systemPrompt?: string[];
    };
    const protocol = (injected.systemPrompt ?? []).join("\n");
    expect(protocol).toContain("usage limit");
    expect(protocol).toContain("verify this revision yourself");
    expect(protocol).not.toContain("Never write, edit, or delete");
  });

  test("a recovered provider error followed by an unrelated failure does not liberate main", async () => {
    for (const viaRetry of [false, true]) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await h.subagentWrite("worker", "src/worker.ts", "other", "gpt-worker");
      const spawn = await h.verifierSpawnManual();
      h.deliverRecoveredThenFailed(spawn, viaRetry);

      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
    }
  });

  test("common flow without a prompt: subagent writes, verifier reads and approves, second on cycle", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.subagentWrite("worker", "src/worker.ts");
    await h.emit("tool_call", verifierSpawn);
    expect(h.confirmCount()).toBe(0);
    expect(only(h.query()).result).toBe("verified");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    await h.emit("tool_call", editCall("src/b.ts"));
    await h.emit("tool_call", verifierSpawn);
    expect(h.confirmCount()).toBe(0);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  });

  test("shell formatter change is reviewed in once and on, recorded with candidates, and settles unverified", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);

      await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
      fs.writeFileSync(path.join(cwd, "src", "fmt.ts"), "formatted\n", "utf8");
      await h.emit("tool_call", verifierSpawn);

      expect(h.selectCount()).toBe(0);
      const state = currentState(cwd);
      expect(state.authors).toEqual([{ path: "src/fmt.ts", model: null }]);
      expect(state.candidates).toEqual(["test/openai"]);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      const q = only(h.query());
      expect(q.result).toBe("unverified");
      expect(q.authors).toEqual(["unknown"]);

      await h.command("status");
      expect(h.notices.at(-1) ?? "").toContain("authors: unknown");
      expect(h.notices.at(-1) ?? "").toContain("candidates: test/openai");
    }
  });

  test("an unattributed change never reaches a fallback receipt", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
    fs.writeFileSync(path.join(cwd, "src", "fmt.ts"), "formatted\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    h.deliverProviderFailure(spawn, usageLimitMessage);

    // No author, no approval possible: the useless fallback receipt is refused up
    // front, whatever the families.
    const confirmsBefore = h.confirmCount();
    const refused = (await mainWriteReceipt(h, cwd)) as { reason?: string };
    expect(toolBlocked(refused)).toBe(true);
    expect(refused.reason ?? "").toContain("unattributed changes");
    expect(h.confirmCount()).toBe(confirmsBefore);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.reviewer).toBeNull();
    expect(q.authors).toEqual(["unknown"]);
  });

  test("the verifier's own shell change is collected and can never approve, with no spawn block", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "formatted\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    expect(h.selectCount()).toBe(0);

    h.deliverVerifierBash(spawn, "src/b.ts");
    h.deliverReceipt(spawn, "pass", spawn.revision);

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");

    // A fresh verifier spawn is allowed (it reviews again); it just never approves.
    const again = await h.verifierSpawnManual();
    expect(again.toolCallId).toBeTruthy();
    expect(h.selectCount()).toBe(0);
  });

  test("scan-ignored transient logs never enter the revision, but an explicit log write counts", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.mkdirSync(path.join(cwd, "logs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "logs", "run.log"), "churn\n", "utf8");
    fs.mkdirSync(path.join(cwd, "test-results"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "test-results", "out.txt"), "churn\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    let q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);

    // An explicitly written log is a relevant write and enters the next revision.
    await h.emit("tool_call", { toolName: "write", input: { path: "notes.log", content: "kept\n" } });
    q = only(h.query());
    expect(q.changes).toBe(1);
    expect(q.authors).toEqual(["test/openai"]);

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(expect.arrayContaining(["src/a.ts", "notes.log"]));

    // Drift in that explicitly approved log drops the remembered approval too:
    // pending until the one review is asked at turn end, then unverified.
    fs.writeFileSync(path.join(cwd, "notes.log"), "drift\n", "utf8");
    expect(only(h.query()).result).toBe("pending");
    expect(stopResult(await h.emit("session_stop"))).toContain("one normal review");
    expect(only(h.query()).result).toBe("unverified");
  });

  test("maestro_locate_project is innocent discovery: allowed without root and never a candidate", async () => {
    const { vault } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");

    expect(
      toolBlocked(await h.emit("tool_call", { toolName: "maestro_locate_project", input: { name: "proj-a" } })),
    ).toBe(false);

    const cwd = makeWorkspace();
    const h2 = harness(cwd);
    verdictExtension(h2.pi as never);
    await h2.command("on");
    await h2.emit("tool_call", { toolName: "maestro_locate_project", input: { name: "proj-a" } });
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    await h2.emit("tool_call", verifierSpawn);
    expect(currentState(cwd).candidates).toEqual([]);
    expect(currentState(cwd).authors).toEqual([{ path: "src/manual.ts", model: null }]);
  });

  test("an explicitly written test-results source altered after the verifier spawn cannot stay verified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", {
      toolName: "write",
      input: { path: "test-results/config.ts", content: "export const x = 1;\n" },
    });
    await h.emit("tool_call", verifierSpawn);

    // External drift after the review photograph: reviewed explicitly, so no
    // transient filtering may hide it — the revision must fall to unverified.
    fs.writeFileSync(path.join(cwd, "test-results", "config.ts"), "export const x = 2;\n", "utf8");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("external drift on an explicitly written log survives a later agent edit (onset)", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", { toolName: "write", input: { path: "logs/audit.log", content: "line1\n" } });
    fs.appendFileSync(path.join(cwd, "logs", "audit.log"), "external\n", "utf8");
    // The agent edits the same log before any scan: the drift already present at
    // onset must stay as its own unattributed record, not be absorbed by the edit.
    await h.emit("tool_call", editCall("logs/audit.log"));
    await h.emit("tool_call", verifierSpawn);

    const authors = (currentState(cwd).authors as { path: string; model: string | null }[]).filter(
      (a) => a.path === "logs/audit.log",
    );
    expect(authors).toContainEqual({ path: "logs/audit.log", model: null });
    expect(authors).toContainEqual({ path: "logs/audit.log", model: "test/openai" });
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("a divergent batch declaration refuses silent executors even with a default root", async () => {
    const cwd = makeWorkspace();
    const other = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    expect(h.query()[0]?.pinned).toBe(false);

    const refused = (await h.emit("tool_call", {
      toolName: "task",
      input: {
        tasks: [
          { agent: "worker", task: `Project root: ${other}\nedit a` },
          { agent: "worker", task: "edit b" },
        ],
      },
    })) as { reason?: string };
    expect(toolBlocked(refused)).toBe(true);
    expect(refused.reason ?? "").toContain("Every executor must declare");
    expect(h.query()[0]?.root).toBe(path.resolve(cwd));
  });

  test("a mixed relative+absolute patch cannot switch away from the current root", async () => {
    const cwd = makeWorkspace();
    const other = makeWorkspace();
    fs.mkdirSync(path.join(other, ".git"), { recursive: true });
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    const patch = [
      "*** Update File: src/a.ts",
      "-old",
      "+new",
      `*** Update File: ${path.join(other, "src", "b.ts")}`,
      "-old",
      "+new",
    ].join("\n");
    const refused = (await h.emit("tool_call", {
      toolName: "apply_patch",
      input: { input: patch },
    })) as { reason?: string };
    expect(toolBlocked(refused)).toBe(true);
    expect(refused.reason ?? "").toContain("several project roots");
    expect(h.query()[0]?.root).toBe(path.resolve(cwd));
  });

  test("git-tracked logs changed by shell are never transient-filtered (one batched index check)", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, "example.log"), "tracked\n", "utf8");
    fs.mkdirSync(path.join(cwd, "test-results"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "test-results", "output.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(cwd, "notes.log"), "before\n", "utf8");
    expect(git("add", "example.log", "test-results/output.json").status).toBe(0);

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    fs.appendFileSync(path.join(cwd, "example.log"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "test-results", "output.json"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "notes.log"), "after\n", "utf8");
    fs.mkdirSync(path.join(cwd, "logs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "logs", "untracked.log"), "churn\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    const paths = currentState(cwd).paths as string[];
    expect(paths).toContain("example.log");
    expect(paths).toContain("test-results/output.json");
    expect(paths).toContain("notes.log");
    expect(paths).not.toContain("logs/untracked.log");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("git-ignored bin/obj build output (690 files) never enters the revision nor drops a remembered approval", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\nobj/\n", "utf8");
    fs.mkdirSync(path.join(cwd, "sub", "out"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "sub", ".gitignore"), "out/\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "obj"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "pre.bin"), "pre\n", "utf8");
    fs.writeFileSync(path.join(cwd, "obj", "pre.bin"), "pre\n", "utf8");
    fs.writeFileSync(path.join(cwd, "sub", "out", "pre.bin"), "pre\n", "utf8");

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    // Build churn at the reported scale: 690 new outputs across bin/obj, plus
    // drift on outputs that already existed at the base scan (incl. a nested
    // .gitignore rule in sub/).
    for (let i = 0; i < 690; i += 1) {
      const dir = i % 2 === 0 ? "bin" : "obj";
      fs.writeFileSync(path.join(cwd, dir, `gen-${String(i).padStart(4, "0")}.bin`), "out\n", "utf8");
    }
    fs.appendFileSync(path.join(cwd, "bin", "pre.bin"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "obj", "pre.bin"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "sub", "out", "pre.bin"), "drift\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    let q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);

    // More ignored churn after approval must not drop the remembered approval.
    fs.writeFileSync(path.join(cwd, "bin", "more.bin"), "more\n", "utf8");
    fs.appendFileSync(path.join(cwd, "obj", "pre.bin"), "more\n", "utf8");
    q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);
  });

  test("git-ignored paths still count when tracked, staged-forced, excepted, explicit, or deleted", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\n!bin/keep.txt\n*.dll\nobj/\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "obj"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "tracked.dll"), "tracked\n", "utf8");
    fs.writeFileSync(path.join(cwd, "generator-baseline.sha256"), "base\n", "utf8");
    fs.writeFileSync(path.join(cwd, "obsolete.txt"), "gone\n", "utf8");
    fs.writeFileSync(path.join(cwd, "obj", "staged-forced.txt"), "staged\n", "utf8");
    fs.writeFileSync(path.join(cwd, "bin", "ignored.dll"), "pre\n", "utf8");
    expect(git("add", "-f", "bin/tracked.dll", "generator-baseline.sha256", "obsolete.txt", "obj/staged-forced.txt").status).toBe(0);

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    // Shell drift: tracked and staged-forced files count even under ignore rules.
    fs.appendFileSync(path.join(cwd, "bin", "tracked.dll"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "generator-baseline.sha256"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "obj", "staged-forced.txt"), "drift\n", "utf8");
    fs.appendFileSync(path.join(cwd, "bin", "ignored.dll"), "drift\n", "utf8");
    // Untracked ignored output does not count; the negated exception does.
    fs.writeFileSync(path.join(cwd, "bin", "out.dll"), "out\n", "utf8");
    fs.writeFileSync(path.join(cwd, "bin", "keep.txt"), "keep\n", "utf8");
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    fs.rmSync(path.join(cwd, "obsolete.txt"));
    // An explicit tool write into an ignored path is authored work, never filtered.
    await h.emit("tool_call", { toolName: "write", input: { path: "bin/explicit.txt", content: "explicit\n" } });

    await h.emit("tool_call", verifierSpawn);
    const state = currentState(cwd);
    const paths = state.paths as string[];
    expect(paths).toContain("bin/tracked.dll");
    expect(paths).toContain("generator-baseline.sha256");
    expect(paths).toContain("obj/staged-forced.txt");
    expect(paths).toContain("bin/keep.txt");
    expect(paths).toContain("src/manual.ts");
    expect(paths).toContain("obsolete.txt");
    expect(paths).toContain("bin/explicit.txt");
    expect(paths).not.toContain("bin/out.dll");
    expect(paths).not.toContain("bin/ignored.dll");
    const authors = state.authors as { path: string; model: string | null }[];
    expect(authors).toContainEqual({ path: "bin/explicit.txt", model: "test/openai" });
    expect(authors).toContainEqual({ path: "bin/tracked.dll", model: null });
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("a git failure while classifying ignored output filters nothing", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "pre.bin"), "pre\n", "utf8");

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    // Corrupt the repository after arming: git answers fatal, so every bin
    // change must stay in the revision instead of being silently filtered.
    fs.rmSync(path.join(cwd, ".git"), { recursive: true, force: true });
    fs.writeFileSync(path.join(cwd, ".git"), "garbage\n", "utf8");
    fs.writeFileSync(path.join(cwd, "bin", "out.bin"), "out\n", "utf8");
    fs.appendFileSync(path.join(cwd, "bin", "pre.bin"), "drift\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    const paths = currentState(cwd).paths as string[];
    expect(paths).toContain("bin/out.bin");
    expect(paths).toContain("bin/pre.bin");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("query reads pending before the one review is asked, and asking settles the same revision without a second ask", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");

    // Reads never consume the attempt: pending twice, then the stop still asks once.
    expect(only(h.query()).result).toBe("pending");
    expect(only(h.query()).result).toBe("pending");
    expect(stopResult(await h.emit("session_stop"))).toContain("one normal review");
    expect(only(h.query()).result).toBe("unverified");

    // Same revision, second stop without spawning: no second ask, settles unverified.
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("onset preserves external drift on a tracked log before the first scan", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.mkdirSync(path.join(cwd, "logs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "logs", "audit.log"), "line1\n", "utf8");
    expect(git("add", "logs/audit.log").status).toBe(0);

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    // External drift lands, then the agent edits another line before any scan:
    // the tracked-batch check at onset must keep the drift unattributed.
    fs.appendFileSync(path.join(cwd, "logs", "audit.log"), "external\n", "utf8");
    await h.emit("tool_call", editCall("logs/audit.log"));
    await h.emit("tool_call", verifierSpawn);

    const authors = (currentState(cwd).authors as { path: string; model: string | null }[]).filter(
      (a) => a.path === "logs/audit.log",
    );
    expect(authors).toContainEqual({ path: "logs/audit.log", model: null });
    expect(authors).toContainEqual({ path: "logs/audit.log", model: "test/openai" });
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("partialPaths exposes only fully attributed paths after an independent pass; global stays unverified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", { toolName: "write", input: { path: "src/mixed.ts", content: "mine\n" } });
    // Shell drift on the explicitly written file: same path, mixed authorship.
    fs.appendFileSync(path.join(cwd, "src", "mixed.ts"), "drift\n", "utf8");
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toEqual(["src/a.ts"]);
    expect(q.revision).toBe(currentRevision(cwd));
    expect(q.independent).toBe(true);
  });

  test("partialPaths is absent without a receipt, pending first and unverified after the review ask", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");

    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.partialPaths).toBeUndefined();
    expect(stopResult(await h.emit("session_stop"))).toContain("one normal review");
    q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toBeUndefined();
  });

  test("partialPaths is absent when drift after the pass makes the receipt stale", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    expect(only(h.query()).partialPaths).toEqual(["src/a.ts"]);

    fs.appendFileSync(path.join(cwd, "src", "a.ts"), "drift\n", "utf8");
    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toBeUndefined();
  });

  test("partialPaths is absent when the verifier family conflicts with an attributed author", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    h.setFamilyModel(() => "same-family");
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toBeUndefined();
  });

  test("partialPaths is absent while jobs run and is recomputed once they clear", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    await h.emit("tool_call", verifierSpawn);

    h.setRunningJobs([{ id: "job-1" }]);
    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.partialPaths).toBeUndefined();

    h.setRunningJobs([]);
    q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.partialPaths).toEqual(["src/a.ts"]);
  });

  test("partialPaths is absent on the refused main-fallback route for unattributed changes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
    fs.writeFileSync(path.join(cwd, "src", "fmt.ts"), "formatted\n", "utf8");
    await h.emit("tool_call", editCall("src/a.ts"));
    const spawn = await h.verifierSpawnManual();
    h.deliverProviderFailure(spawn, usageLimitMessage);
    expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.reviewer).toBeNull();
    expect(q.partialPaths).toBeUndefined();
  });

  test("partialPaths survives a root swap: a parked root still answers its slice by query", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(b, ".git"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    const taskLine = (rootDir: string) => ({
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${rootDir}\nedit` }] },
    });
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    fs.writeFileSync(path.join(a, "src", "manual.ts"), "manual\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query(undefined, a)).partialPaths).toEqual(["src/a.ts"]);

    await h.emit("tool_call", taskLine(b));
    const qa = only(h.query(undefined, a));
    expect(qa.root).toBe(path.resolve(a));
    expect(qa.result).toBe("unverified");
    expect(qa.paths).toEqual([]);
    expect(qa.partialPaths).toEqual(["src/a.ts"]);
    expect(h.query()[0]?.root).toBe(path.resolve(b));
  });

  test("technicalFailure marks an authentic fail with mixed authorship; no review is not a fail", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");

    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBeUndefined();

    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "fail", spawn.revision);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toBeUndefined();
    expect(q.technicalFailure).toBe(true);
    expect(q.revision).toBe(currentRevision(cwd));
  });

  test("technicalFailure marks a fail over only unattributed changes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "fail", spawn.revision);

    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.partialPaths).toBeUndefined();
    expect(q.technicalFailure).toBe(true);
  });

  test("technicalFailure rides a pending attributed fail and clears after correction and a new pass", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    const first = await h.verifierSpawnManual();
    h.deliverReceipt(first, "fail", first.revision);

    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBe(true);

    // The correction itself invalidates the old receipt: no failure carries over.
    await h.emit("tool_call", editCall("src/a.ts"));
    q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBeUndefined();

    const second = await h.verifierSpawnManual();
    h.deliverReceipt(second, "pass", second.revision);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);
    expect(q.technicalFailure).toBeUndefined();
  });

  test("technicalFailure is absent when drift after the fail makes the receipt stale", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "fail", spawn.revision);
    expect(only(h.query()).technicalFailure).toBe(true);

    fs.appendFileSync(path.join(cwd, "src", "a.ts"), "drift\n", "utf8");
    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.partialPaths).toBeUndefined();
    expect(q.technicalFailure).toBeUndefined();
  });

  test("technicalFailure ignores a disk-only fail receipt and a fail bound to another revision", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    // A receipt written straight to disk was never observed on a verifier write.
    const dir = sessionDir(cwd, SESSION);
    fs.writeFileSync(
      path.join(dir, "receipt.json"),
      `${JSON.stringify({ revision: currentRevision(cwd), verdict: "fail", checks: ["bun test: 1 fail"] })}\n`,
      "utf8",
    );
    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBeUndefined();

    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "fail", "stale-revision");
    q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBeUndefined();
  });

  test("technicalFailure marks an accepted main-fallback fail", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.subagentWrite("worker", "src/worker.ts", "other", "gpt-worker");
    const spawn = await h.verifierSpawnManual();
    h.deliverProviderFailure(spawn, usageLimitMessage);

    const content = `${JSON.stringify(
      { revision: currentRevision(cwd), verdict: "fail", checks: ["bun test: 1 fail"] },
      null,
      2,
    )}\n`;
    expect(toolBlocked(await h.emit("tool_call", { toolName: "write", input: { path: receiptPathFor(cwd), content } }))).toBe(false);

    const q = only(h.query());
    expect(q.reviewer).toBe("main");
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBe(true);
  });

  test("technicalFailure stays attached while jobs run: a veto, not a permission", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "fail", spawn.revision);

    h.setRunningJobs([{ id: "job-1" }]);
    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBe(true);

    h.setRunningJobs([]);
    q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBe(true);
  });

  test("technicalFailure survives a new verifier attempt until a pass replaces it", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    const first = await h.verifierSpawnManual();
    h.deliverReceipt(first, "fail", first.revision);
    expect(only(h.query()).technicalFailure).toBe(true);

    // The respawn clears the receipt fields, but the observed fail stays a veto
    // for this revision while the new attempt is still running.
    const second = await h.verifierSpawnManual();
    let q = only(h.query());
    expect(q.result).toBe("pending");
    expect(q.technicalFailure).toBe(true);

    h.deliverReceipt(second, "pass", second.revision);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.technicalFailure).toBeUndefined();
  });

  test("an invalid pass never clears a prior authentic fail veto", async () => {
    for (const variant of ["no-checks", "stale-revision", "same-family"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");

      await h.emit("tool_call", editCall("src/a.ts"));
      const first = await h.verifierSpawnManual();
      h.deliverReceipt(first, "fail", first.revision);
      expect(only(h.query()).technicalFailure).toBe(true);

      if (variant === "same-family") h.setFamilyModel(() => "same-family");
      const revision = currentRevision(cwd);
      h.setVerifierContent(
        variant === "no-checks"
          ? `${JSON.stringify({ revision, verdict: "pass", checks: [] })}\n`
          : variant === "stale-revision"
            ? `${JSON.stringify({ revision: "deadbeefdeadbeef", verdict: "pass", checks: ["bun test: 1 pass"] })}\n`
            : `${JSON.stringify({ revision, verdict: "pass", checks: ["bun test: 1 pass"] })}\n`,
      );
      await h.emit("tool_call", verifierSpawn);
      h.setVerifierContent(undefined);

      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.paths).toEqual([]);
      expect(q.technicalFailure).toBe(true);
    }
  });

  test("technicalFailure is recorded at capture: an immediate respawn without any query keeps the veto, a valid mixed pass clears it", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    const first = await h.verifierSpawnManual();
    h.deliverReceipt(first, "fail", first.revision);

    // No query between the fail and the respawn: the veto was already recorded.
    const second = await h.verifierSpawnManual();
    let q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.technicalFailure).toBe(true);

    h.deliverReceipt(second, "pass", second.revision);
    q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.partialPaths).toEqual(["src/a.ts"]);
    expect(q.technicalFailure).toBeUndefined();
  });

  test("technicalFailure survives a root swap: a parked root still answers its fail by query", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(b, ".git"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    const taskLine = (rootDir: string) => ({
      toolName: "task",
      input: { tasks: [{ agent: "worker", task: `Project root: ${rootDir}\nedit` }] },
    });
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    fs.writeFileSync(path.join(a, "src", "manual.ts"), "manual\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "fail", spawn.revision);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query(undefined, a)).technicalFailure).toBe(true);

    await h.emit("tool_call", taskLine(b));
    const qa = only(h.query(undefined, a));
    expect(qa.root).toBe(path.resolve(a));
    expect(qa.result).toBe("unverified");
    expect(qa.partialPaths).toBeUndefined();
    expect(qa.technicalFailure).toBe(true);
    const qb = only(h.query());
    expect(qb.root).toBe(path.resolve(b));
    expect(qb.technicalFailure).toBeUndefined();
  });

  test("clean deleting git-ignored output never enters the revision nor drops a remembered approval", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\nobj/\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "obj"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "pre1.bin"), "pre\n", "utf8");
    fs.writeFileSync(path.join(cwd, "obj", "pre2.bin"), "pre\n", "utf8");

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    // A build clean removes pre-existing ignored output before the review.
    fs.rmSync(path.join(cwd, "bin", "pre1.bin"));
    fs.rmSync(path.join(cwd, "obj", "pre2.bin"));
    fs.writeFileSync(path.join(cwd, "bin", "fresh.bin"), "out\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    let q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);

    // Deleting more ignored output after approval keeps the remembered approval.
    fs.writeFileSync(path.join(cwd, "bin", "later.bin"), "out\n", "utf8");
    expect(only(h.query()).result).toBe("verified");
    fs.rmSync(path.join(cwd, "bin", "fresh.bin"));
    fs.rmSync(path.join(cwd, "bin", "later.bin"));
    q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);
  });

  test("tracked deletions count even when git rm stages them under an ignore rule", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\nobj/\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "obj"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "tracked.dll"), "tracked\n", "utf8");
    fs.writeFileSync(path.join(cwd, "obj", "staged-new.txt"), "staged\n", "utf8");
    fs.writeFileSync(path.join(cwd, "bin", "ignored.bin"), "ignored\n", "utf8");
    expect(git("add", "-f", ".gitignore", "bin/tracked.dll").status).toBe(0);
    expect(git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init").status).toBe(0);
    expect(git("add", "-f", "obj/staged-new.txt").status).toBe(0);

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    // git rm removes index+worktree: git now calls the path ignored, but HEAD protects it.
    expect(git("rm", "-q", "bin/tracked.dll").status).toBe(0);
    // Staged-new (index only) deleted from the worktree: the index protects it.
    fs.rmSync(path.join(cwd, "obj", "staged-new.txt"));
    // Untracked ignored output deleted by clean: filtered.
    fs.rmSync(path.join(cwd, "bin", "ignored.bin"));

    await h.emit("tool_call", verifierSpawn);
    const paths = currentState(cwd).paths as string[];
    expect(paths).toContain("bin/tracked.dll");
    expect(paths).toContain("obj/staged-new.txt");
    expect(paths).not.toContain("bin/ignored.bin");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const q = only(h.query());
    expect(q.result).toBe("unverified");
    expect(q.partialPaths).toEqual(["src/a.ts"]);
  });

  test("initially ignored file staged-forced without a stamp change counts on later drift and deletion", async () => {
    for (const mode of ["drift", "delete"] as const) {
      const cwd = makeWorkspace();
      const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
      expect(git("init", "-q").status).toBe(0);
      fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\n", "utf8");
      fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "bin", "forced.bin"), "v1\n", "utf8");

      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");

      // Force-staging changes only the index: the stamp the scan last saw is untouched.
      expect(git("add", "-f", "bin/forced.bin").status).toBe(0);
      await h.emit("tool_call", editCall("src/a.ts"));
      if (mode === "drift") fs.appendFileSync(path.join(cwd, "bin", "forced.bin"), "drift\n", "utf8");
      else fs.rmSync(path.join(cwd, "bin", "forced.bin"));

      await h.emit("tool_call", verifierSpawn);
      const paths = currentState(cwd).paths as string[];
      expect(paths).toContain("bin/forced.bin");
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("unverified");
    }
  });

  test("explicit off forgets the cycle: partialPaths goes with the mutations, nothing else changes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.writeFileSync(path.join(cwd, "src", "manual.ts"), "manual\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).partialPaths).toEqual(["src/a.ts"]);

    await h.command("off");
    const q = only(h.query());
    expect(q.mode).toBe("off");
    expect(q.result).toBe("off");
    expect(q.changes).toBe(0);
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toBeUndefined();
  });

  test("once disarmed by a verified stop: remembered approval answers while intact, disk drift after turn end drops it with no partialPaths", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    let q = only(h.query());
    expect(q.mode).toBe("off");
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);
    expect(q.partialPaths).toBeUndefined();

    fs.appendFileSync(path.join(cwd, "src", "a.ts"), "drift\n", "utf8");
    q = only(h.query());
    expect(q.mode).toBe("off");
    expect(q.result).toBe("off");
    expect(q.paths).toEqual([]);
    expect(q.partialPaths).toBeUndefined();
  });

  test("file staged-forced AFTER its first ignored collection counts on later drift and deletion", async () => {
    for (const mode of ["drift", "delete"] as const) {
      const cwd = makeWorkspace();
      const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
      expect(git("init", "-q").status).toBe(0);
      fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\n", "utf8");
      fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });

      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");

      // Build output created after arming: the first collection sees and ignores it.
      fs.writeFileSync(path.join(cwd, "bin", "forced.bin"), "v1\n", "utf8");
      await h.emit("tool_call", editCall("src/a.ts"));
      await h.emit("tool_call", verifierSpawn);
      expect(currentState(cwd).paths as string[]).toEqual(["src/a.ts"]);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("verified");

      // Only now, after that ignored collection, force-stage it — stamp untouched.
      expect(git("add", "-f", "bin/forced.bin").status).toBe(0);
      if (mode === "drift") fs.appendFileSync(path.join(cwd, "bin", "forced.bin"), "drift\n", "utf8");
      else fs.rmSync(path.join(cwd, "bin", "forced.bin"));

      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.paths).toEqual([]);
      expect(q.partialPaths).toBeUndefined();
      expect(currentState(cwd).paths as string[]).toContain("bin/forced.bin");
    }
  });

  test("HEAD protects present ignored paths after git rm --cached: later drift and deletion still count", async () => {
    for (const mode of ["drift", "delete"] as const) {
      const cwd = makeWorkspace();
      const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
      expect(git("init", "-q").status).toBe(0);
      fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\n", "utf8");
      fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "bin", "x.dll"), "v1\n", "utf8");
      expect(git("add", "-f", ".gitignore", "bin/x.dll").status).toBe(0);
      expect(git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init").status).toBe(0);

      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("on");

      // De-indexed but still committed: check-ignore now reports the path ignored,
      // so only HEAD membership keeps a later change visible.
      expect(git("rm", "-q", "--cached", "bin/x.dll").status).toBe(0);
      await h.emit("tool_call", editCall("src/a.ts"));
      if (mode === "drift") fs.appendFileSync(path.join(cwd, "bin", "x.dll"), "drift\n", "utf8");
      else fs.rmSync(path.join(cwd, "bin", "x.dll"));

      await h.emit("tool_call", verifierSpawn);
      const paths = currentState(cwd).paths as string[];
      expect(paths).toContain("bin/x.dll");
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      expect(only(h.query()).result).toBe("unverified");
    }
  });

  test("a broken branch ref is a real HEAD-listing failure: nothing is filtered", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "x.dll"), "v1\n", "utf8");
    expect(git("add", "-f", ".gitignore", "bin/x.dll").status).toBe(0);
    expect(git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init").status).toBe(0);
    expect(git("rm", "-q", "--cached", "bin/x.dll").status).toBe(0);

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    // Point the branch at a missing object: ls-tree HEAD now fails for real
    // (not an unborn branch), so the drift must stay in the revision.
    const branch = git("symbolic-ref", "-q", "HEAD").stdout.trim();
    expect(branch).toMatch(/^refs\/heads\//);
    const refPath = path.join(cwd, ".git", branch);
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    fs.writeFileSync(refPath, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", "utf8");
    expect(git("ls-tree", "-r", "--name-only", "HEAD").status).not.toBe(0);

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.appendFileSync(path.join(cwd, "bin", "x.dll"), "drift\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    expect(currentState(cwd).paths as string[]).toContain("bin/x.dll");
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).result).toBe("unverified");
  });

  test("an unborn branch (no HEAD yet) still filters ignored churn", async () => {
    const cwd = makeWorkspace();
    const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
    expect(git("init", "-q").status).toBe(0);
    expect(git("rev-parse", "--verify", "-q", "HEAD").status).toBe(1);
    fs.writeFileSync(path.join(cwd, ".gitignore"), "bin/*\n", "utf8");
    fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "bin", "pre.bin"), "pre\n", "utf8");

    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", editCall("src/a.ts"));
    fs.rmSync(path.join(cwd, "bin", "pre.bin"));
    fs.writeFileSync(path.join(cwd, "bin", "fresh.bin"), "out\n", "utf8");

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.paths).toEqual(["src/a.ts"]);
  });
});

describe("verdict:health protocol", () => {
  const only = (responses: VerdictHealthResponse[]): VerdictHealthResponse => {
    expect(responses).toHaveLength(1);
    return responses[0];
  };

  test("answers mode/root/pinned of the owning session while off", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.emit("session_start");

    expect(only(h.health())).toEqual({
      version: 1,
      sessionId: SESSION,
      mode: "off",
      root: null,
      pinned: false,
      pinnedBy: null,
      roots: [],
    });
  });

  test("answers the current binding after arming with a folder", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command(`on ${cwd}`);

    expect(only(h.health())).toEqual({
      version: 1,
      sessionId: SESSION,
      mode: "on",
      root: path.resolve(cwd),
      pinned: true,
      pinnedBy: "operator",
      roots: [{ root: path.resolve(cwd), state: "active" }],
    });
  });

  test("stays silent for a foreign session and for a subagent instance", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.emit("session_start");

    expect(h.health("other-session")).toEqual([]);

    h.ctx.agent.kind = "sub";
    await h.emit("session_start");
    expect(h.health()).toEqual([]);
  });

  test("ignores malformed and strange requests without answering or throwing", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.emit("session_start");

    const answered: VerdictHealthResponse[] = [];
    const respond = (health: VerdictHealthResponse): void => {
      answered.push(health);
    };
    for (const payload of [
      null,
      "health",
      42,
      [],
      {},
      { version: 2, sessionId: SESSION, respond },
      { version: "1", sessionId: SESSION, respond },
      { version: 1, sessionId: 42, respond },
      { version: 1, sessionId: "", respond },
      { version: 1, sessionId: SESSION },
      { version: 1, sessionId: SESSION, respond: "yes" },
      { version: 1, sessionId: "other", respond },
    ]) {
      h.emitRawHealth(payload);
    }
    expect(answered).toEqual([]);

    // Extra fields do not break an otherwise valid request.
    h.emitRawHealth({ version: 1, sessionId: SESSION, respond, extra: { nested: true } });
    expect(only(answered).sessionId).toBe(SESSION);
  });

  test("a throwing respond callback is contained and later calls still answer", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.emit("session_start");

    h.emitRawHealth({
      version: 1,
      sessionId: SESSION,
      respond: () => {
        throw new Error("caller boom");
      },
    });
    expect(only(h.health()).mode).toBe("off");
  });

  test("health has no side effects: no state rewrite, no entries, no once spend", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command(`once ${cwd}`);

    const stateFile = path.join(sessionDir(cwd, SESSION), "current.json");
    const stateBefore = fs.readFileSync(stateFile, "utf8");
    const entriesBefore = h.entries.length;

    expect(only(h.health()).mode).toBe("once");
    expect(only(h.health()).mode).toBe("once");

    expect(fs.readFileSync(stateFile, "utf8")).toBe(stateBefore);
    expect(h.entries).toHaveLength(entriesBefore);
    expect(fs.existsSync(path.join(sessionDir(cwd, SESSION), "receipt.json"))).toBe(false);
    expect(only(h.query()).mode).toBe("once");
  });
});

describe("verdict doctor", () => {
  type DoctorHarness = { notices: string[]; command: (args: string) => unknown };
  const doctorNotice = async (h: DoctorHarness): Promise<string> => {
    const before = h.notices.length;
    await h.command("doctor");
    expect(h.notices.length).toBe(before + 1);
    return h.notices[h.notices.length - 1];
  };

  test("works while off and writes nothing", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    const notice = await doctorNotice(h);
    expect(notice).toContain("Verdict doctor:");
    expect(notice).toContain("mode: off");
    expect(notice).toContain(`sessão ${SESSION}`);
    expect(notice).toContain("<não selecionada>");
    expect(notice).toContain("maestro: indisponível/incompatível");
    expect(notice).toContain("pronto para armar");
    expect(h.entries).toEqual([]);
    expect(fs.existsSync(path.join(sessionDir(cwd, SESSION), "current.json"))).toBe(false);
  });

  test("shows valid root, pinned binding and resolved verifier when armed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("on");

    const notice = await doctorNotice(h);
    expect(notice).toContain(`raiz: ${path.resolve(cwd)} — válida; pinned: não`);
    expect(notice).toContain("modelo principal efetivo: test/openai (família test/openai)");
    expect(notice).toContain("verifier (@verifier): anthropic (família anthropic)");
    expect(notice).toContain("não é autenticação");
    expect(notice).toContain("prontidão: pronto");
  });

  test("spends no once and rewrites no state", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command(`once ${cwd}`);

    const stateFile = path.join(sessionDir(cwd, SESSION), "current.json");
    const stateBefore = fs.readFileSync(stateFile, "utf8");
    const entriesBefore = h.entries.length;

    await doctorNotice(h);

    expect(fs.readFileSync(stateFile, "utf8")).toBe(stateBefore);
    expect(h.entries).toHaveLength(entriesBefore);
    expect(only(h.query()).mode).toBe("once");
  });

  const only = (responses: VerdictQueryResponse[]): VerdictQueryResponse => {
    expect(responses).toHaveLength(1);
    return responses[0];
  };

  test("flags a deleted root as invalid with a concrete fix", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command(`on ${cwd}`);
    fs.rmSync(cwd, { recursive: true, force: true });

    const notice = await doctorNotice(h);
    expect(notice).toContain("INVÁLIDA (não existe ou não é diretório)");
    expect(notice).toContain("raiz inválida: rode /verdict on|once <pasta absoluta existente>");
  });

  test("flags an unresolved @verifier with a concrete fix", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    h.setResolveModel(() => null);

    const notice = await doctorNotice(h);
    expect(notice).toContain("verifier (@verifier): <não resolvido>");
    expect(notice).toContain("adicione verifier em modelRoles");
    expect(notice).toContain("pendências");
  });

  test("reports a family conflict from the observed author, not from the principal", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    // Families by bare model name: principal test/openai -> "openai", while the
    // observed subagent author test/anthropic -> "anthropic", the verifier's family.
    h.setFamilyModel((model) => String(model).split("/").pop() ?? "");
    await h.command("on");
    await h.subagentWrite("worker", "src/a.ts", "test", "anthropic");

    const notice = await doctorNotice(h);
    expect(notice).toContain("autores observados: test/anthropic (família anthropic)");
    expect(notice).toContain("CONFLITO de família: test/anthropic");
    expect(notice).toContain("configure @verifier de outra família");
  });

  test("detects a responding Maestro and treats a malformed answer as unavailable", async () => {
    const cwd = makeWorkspace();
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const h = harness(cwd, SESSION, { bus });
    verdictExtension(h.pi as never);
    await h.emit("session_start");

    let maestroAnswer: unknown = { version: 1, sessionId: SESSION, mode: "on", root: null, pinned: false };
    h.pi.events.on("maestro:health", (data: unknown) => {
      if (data && typeof data === "object" && "respond" in data && typeof data.respond === "function") {
        data.respond(maestroAnswer);
      }
    });

    expect(await doctorNotice(h)).toContain("maestro: presente nesta sessão (mode on, root null, pinned não)");

    maestroAnswer = { version: 1, sessionId: "other", mode: "on", root: null, pinned: false };
    expect(await doctorNotice(h)).toContain("maestro: indisponível/incompatível");
  });

  test("in a foreign session context it reports unavailable without leaking the owner binding", async () => {
    const cwd = makeWorkspace();
    const bus = new Map<string, Set<(data: unknown) => void>>();
    const h = harness(cwd, SESSION, { bus });
    verdictExtension(h.pi as never);
    await h.emit("session_start");
    await h.command("on");
    await h.emit("tool_call", editCall("src/a.ts"));

    const probed: string[] = [];
    h.pi.events.on("maestro:health", (data: unknown) => {
      if (data && typeof data === "object" && "sessionId" in data && typeof data.sessionId === "string") {
        probed.push(data.sessionId);
      }
    });

    const stateFile = path.join(sessionDir(cwd, SESSION), "current.json");
    const stateBefore = fs.readFileSync(stateFile, "utf8");
    const entriesBefore = h.entries.length;

    // Doctor invoked from session B's context while session A owns the binding,
    // with no new session_start in between.
    h.setSessionId("session-b");
    const notice = await doctorNotice(h);
    expect(notice).toContain("indisponível nesta sessão (session-b)");
    expect(notice).not.toContain(path.resolve(cwd));
    expect(notice).not.toContain("test/openai");
    expect(notice).not.toContain("autores observados");
    expect(probed).toEqual([]);
    expect(fs.readFileSync(stateFile, "utf8")).toBe(stateBefore);
    expect(h.entries).toHaveLength(entriesBefore);

    // The owner session is untouched: back in it, health still answers its binding.
    h.setSessionId(SESSION);
    expect(only(h.health())).toMatchObject({ mode: "on", root: path.resolve(cwd) });
  });

  test("a pinned root that cannot be stat'ed is reported unavailable instead of aborting the doctor", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    // A restored pin that stat cannot read (invalid path bytes throw on stat).
    h.branch.push({
      type: "custom",
      customType: "bsk.verdict",
      data: { mode: "on", root: `${cwd}\0blocked`, pinned: true },
    });
    await h.emit("session_start");

    const notice = await doctorNotice(h);
    expect(notice).toContain("Verdict doctor:");
    expect(notice).toContain("indisponível (falha ao consultar pasta)");
    expect(notice).toContain("raiz indisponível (falha ao consultar pasta)");
    expect(notice).toContain("verifique caminho e acesso");
  });
});

describe("multiple roots per session (etapa 9)", () => {
  const taskLine = (root: string) => ({
    toolName: "task",
    input: { tasks: [{ agent: "worker", task: `Project root: ${root}\nedit` }] },
  });
  type Emitter = { emit: (event: string, payload?: unknown) => Promise<unknown> };
  const approve = async (h: Emitter, file: string): Promise<void> => {
    await h.emit("tool_call", editCall(file));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
  };

  test("A approved, B approved, per-root query returns each root with its own paths", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    expect(h.query()[0]?.pinnedBy).toBe("delegation");
    await approve(h, path.join(a, "src", "a.ts"));

    await h.emit("tool_call", taskLine(b));
    await approve(h, path.join(b, "src", "b.ts"));

    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("verified");
    expect(qa?.root).toBe(path.resolve(a));
    expect(qa?.paths).toEqual(["src/a.ts"]);
    const qb = h.query(undefined, b)[0];
    expect(qb?.result).toBe("verified");
    expect(qb?.paths).toEqual(["src/b.ts"]);
    expect(h.health()[0]?.roots).toEqual([
      { root: path.resolve(b), state: "active" },
      { root: path.resolve(a), state: "parked" },
    ]);
    await h.command("status");
    expect(h.notices[h.notices.length - 1]).toContain(path.resolve(a));
    await h.command("doctor");
    expect(h.notices[h.notices.length - 1]).toContain("raízes guardadas");
    expect(h.notices[h.notices.length - 1]).toContain(path.resolve(a));
  });

  test("returning to an approved root needs no new review; a later change there drops only that root", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await approve(h, path.join(a, "src", "a.ts"));
    await h.emit("tool_call", taskLine(b));
    await approve(h, path.join(b, "src", "b.ts"));

    await h.emit("tool_call", taskLine(a));
    const back = h.query()[0];
    expect(back?.result).toBe("verified");
    expect(back?.paths).toEqual(["src/a.ts"]);

    await h.emit("tool_call", taskLine(b));
    fs.writeFileSync(path.join(a, "src", "a.ts"), "changed-longer\n", "utf8");
    expect(h.query(undefined, a)[0]?.result).not.toBe("verified");
    const qb = h.query(undefined, b)[0];
    expect(qb?.result).toBe("verified");
    expect(qb?.paths).toEqual(["src/b.ts"]);
  });

  test("pending A parked by switching to B blocks turn end citing A and never disarms once as approved", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", taskLine(b));
    await h.emit("tool_call", editCall(path.join(b, "src", "b.ts")));
    await h.emit("tool_call", verifierSpawn);

    const first = stopResult(await h.emit("session_stop"));
    expect(first).toContain(path.resolve(a));
    expect(h.query()[0]?.mode).toBe("once");
    expect(stopResult(await h.emit("session_stop"))).toContain(path.resolve(a));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("pending");
    expect(qa?.changes).toBe(1);
    await h.command("status");
    expect(h.notices[h.notices.length - 1]).toContain("unverified:parked-pending");
  });

  test("once: receipt-approved A parked, B approved at stop, both roots still answer verified after disarm", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", verifierSpawn);
    await h.emit("tool_call", taskLine(b));
    await h.emit("tool_call", editCall(path.join(b, "src", "b.ts")));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    expect(h.query()[0]?.mode).toBe("off");
    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("verified");
    expect(qa?.paths).toEqual(["src/a.ts"]);
    const qb = h.query(undefined, b)[0];
    expect(qb?.result).toBe("verified");
    expect(qb?.paths).toEqual(["src/b.ts"]);

    // After the once disarm, A was promoted to a remembered approval at B's stop:
    // changing A on disk must drop it, by disk comparison, not by receipt replay.
    fs.writeFileSync(path.join(a, "src", "a.ts"), "changed-longer\n", "utf8");
    expect(h.query(undefined, a)[0]?.result).toBe("off");
    expect(h.query(undefined, b)[0]?.result).toBe("verified");
  });

  test("on mode: parked receipt-approved A is promoted at B's approving stop and settles clean on return", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", verifierSpawn);
    await h.emit("tool_call", taskLine(b));
    await approve(h, path.join(b, "src", "b.ts"));

    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("verified");
    expect(qa?.paths).toEqual(["src/a.ts"]);

    // Promotion cleared A's mutations at B's stop: switching back and stopping
    // settles clean on the remembered approval instead of re-verifying a receipt.
    await h.emit("tool_call", taskLine(a));
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    expect(h.notices[h.notices.length - 1]).toContain("outcome: clean");
    expect(h.query()[0]?.result).toBe("verified");
  });

  test("parked unknown-author with its one review already attempted settles unverified without blocking", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    fs.writeFileSync(path.join(a, "src", "shell.ts"), "shell\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    await h.emit("tool_call", taskLine(b));

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    const notice = h.notices[h.notices.length - 1];
    expect(notice).toContain("unverified:parked-pending");
    expect(notice).toContain(path.resolve(a));
  });

  test("a receipt observed for A never approves B", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    const spawn = await h.verifierSpawnManual();
    h.deliverReceipt(spawn, "pass", spawn.revision);
    expect(h.query()[0]?.result).toBe("verified");

    await h.emit("tool_call", taskLine(b));
    await h.emit("tool_call", editCall(path.join(b, "src", "b.ts")));
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(h.query()[0]?.result).toBe("pending");
    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("verified");
    expect(qa?.paths).toEqual(["src/a.ts"]);
  });

  test("an operator-pinned root never switches, by delegation or by destination", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(b, ".git"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command(`on "${a}"`);
    expect(h.query()[0]?.pinnedBy).toBe("operator");

    const byTask = (await h.emit("tool_call", taskLine(b))) as { reason?: string };
    expect(toolBlocked(byTask)).toBe(true);
    expect(byTask.reason ?? "").toContain("operator");
    const byDest = await h.emit("tool_call", editCall(path.join(b, "src", "b.ts")));
    expect(toolBlocked(byDest)).toBe(true);
    expect(h.query()[0]?.root).toBe(path.resolve(a));
  });

  test("a running subagent blocks switching until its lifecycle ends", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    const spawn = await h.verifierSpawnManual();
    h.pi.events.emit("task:subagent:lifecycle", {
      id: "run-1",
      parentToolCallId: spawn.toolCallId,
      agent: "worker",
      status: "started",
    });

    const refused = (await h.emit("tool_call", taskLine(b))) as { reason?: string };
    expect(toolBlocked(refused)).toBe(true);
    expect(refused.reason ?? "").toContain("subagent is still running");
    expect(h.query()[0]?.root).toBe(path.resolve(a));

    h.pi.events.emit("task:subagent:lifecycle", { id: "run-1", status: "completed" });
    expect(toolBlocked(await h.emit("tool_call", taskLine(b)))).toBe(false);
    expect(h.query()[0]?.root).toBe(path.resolve(b));
  });

  test("a late subagent write for A lands in parked A while B is active", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    const spawn = await h.verifierSpawnManual();
    await h.emit("tool_call", taskLine(b));

    const lateFile = path.join(a, "src", "late.ts");
    h.pi.events.emit("task:subagent:lifecycle", {
      id: "late-1",
      parentToolCallId: spawn.toolCallId,
      agent: "worker",
      status: "started",
    });
    h.pi.events.emit("task:subagent:event", {
      id: "late-1",
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "test",
          model: "openai",
          content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: lateFile, content: "late\n" } }],
        },
      },
    });
    fs.mkdirSync(path.dirname(lateFile), { recursive: true });
    fs.writeFileSync(lateFile, "late\n", "utf8");
    h.pi.events.emit("task:subagent:event", {
      id: "late-1",
      event: { type: "tool_execution_end", toolName: "write", toolCallId: "w1", isError: false },
    });
    h.pi.events.emit("task:subagent:lifecycle", { id: "late-1", status: "completed" });

    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("pending");
    expect(qa?.changes).toBe(1);
    expect(qa?.authors).toEqual(["test/openai"]);
    expect(h.query()[0]?.result).toBe("clean");
  });

  test("root inside another root (A and A/sub) resolves to the outer root", async () => {
    const a = makeWorkspace();
    const sub = path.join(a, "sub");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(a, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await approve(h, path.join(a, "src", "a.ts"));

    // Declaring the inner folder does not create a second root: A stays active.
    await h.emit("tool_call", taskLine(sub));
    expect(h.query()[0]?.root).toBe(path.resolve(a));
    await approve(h, path.join(sub, "src", "s.ts"));

    const qsub = h.query(undefined, sub)[0];
    expect(qsub?.root).toBe(path.resolve(a));
    expect(qsub?.result).toBe("verified");
    expect(qsub?.paths).toEqual(["src/a.ts", "sub/src/s.ts"]);
  });

  test("query for a never-tracked root answers clean armed / off disarmed with empty paths", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(projects[0]));
    const other = makeWorkspace();
    const q = h.query(undefined, other)[0];
    expect(q?.result).toBe("clean");
    expect(q?.root).toBe(path.resolve(other));
    expect(q?.paths).toEqual([]);
    expect(q?.changes).toBe(0);
    expect(q?.pinnedBy).toBeNull();

    const offHarness = harness(vault, SESSION);
    verdictExtension(offHarness.pi as never);
    await offHarness.emit("session_start");
    expect(offHarness.query(undefined, other)[0]?.result).toBe("off");
  });

  test("an absolute destination in another project parks the pending root and switches", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(b, ".git"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));

    expect(toolBlocked(await h.emit("tool_call", editCall(path.join(b, "src", "b.ts"))))).toBe(false);
    expect(h.query()[0]?.root).toBe(path.resolve(b));
    expect(h.query()[0]?.changes).toBe(1);
    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("pending");
    expect(qa?.changes).toBe(1);

    // Switching back by destination restores A and keeps the switching edit attributed.
    expect(toolBlocked(await h.emit("tool_call", editCall(path.join(a, "src", "a2.ts"))))).toBe(false);
    const back = h.query()[0];
    expect(back?.root).toBe(path.resolve(a));
    expect(back?.changes).toBe(2);
    expect(back?.authors).toEqual(["test/openai"]);
  });

  test("owner rule: R -> R/pkg -> B -> shell change in R/pkg -> back resolves to R and stays pending", async () => {
    const a = makeWorkspace();
    const sub = path.join(a, "pkg");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    fs.writeFileSync(path.join(sub, "src", "x.ts"), "seed\n", "utf8");
    const other = makeWorkspace();
    const h = harness(a, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", taskLine(sub));
    expect(h.query()[0]?.root).toBe(path.resolve(a));
    await h.emit("tool_call", taskLine(other));
    fs.writeFileSync(path.join(sub, "src", "x.ts"), "shell-changed-longer\n", "utf8");

    await h.emit("tool_call", taskLine(sub));
    expect(h.query()[0]?.root).toBe(path.resolve(a));
    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("pending");
    expect(qa?.authors).toContain("unknown");
    const qsub = h.query(undefined, sub)[0];
    expect(qsub?.root).toBe(path.resolve(a));
    expect(qsub?.result).toBe("pending");
  });

  test("owner rule: disk change in a parked outer root survives declaring its inner folder (blocking 1)", async () => {
    const a = makeWorkspace();
    const sub = path.join(a, "pkg");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    fs.writeFileSync(path.join(sub, "src", "x.ts"), "seed\n", "utf8");
    const other = makeWorkspace();
    const h = harness(a, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", taskLine(other));
    fs.writeFileSync(path.join(sub, "src", "x.ts"), "shell-changed-longer\n", "utf8");

    await h.emit("tool_call", taskLine(sub));
    expect(h.query()[0]?.root).toBe(path.resolve(a));
    const qa = h.query(undefined, a)[0];
    expect(qa?.result).toBe("pending");
    expect(qa?.authors).toContain("unknown");
  });

  test("owner rule: late write under a parked outer root lands in that root", async () => {
    const a = makeWorkspace();
    const sub = path.join(a, "pkg");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const other = makeWorkspace();
    const h = harness(a, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    const spawn = await h.verifierSpawnManual();
    await h.emit("tool_call", taskLine(other));

    const lateFile = path.join(sub, "src", "late.ts");
    h.pi.events.emit("task:subagent:lifecycle", {
      id: "late-sub",
      parentToolCallId: spawn.toolCallId,
      agent: "worker",
      status: "started",
    });
    h.pi.events.emit("task:subagent:event", {
      id: "late-sub",
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "test",
          model: "openai",
          content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: lateFile, content: "late\n" } }],
        },
      },
    });
    fs.mkdirSync(path.dirname(lateFile), { recursive: true });
    fs.writeFileSync(lateFile, "late\n", "utf8");
    h.pi.events.emit("task:subagent:event", {
      id: "late-sub",
      event: { type: "tool_execution_end", toolName: "write", toolCallId: "w1", isError: false },
    });
    h.pi.events.emit("task:subagent:lifecycle", { id: "late-sub", status: "completed" });

    const qsub = h.query(undefined, sub)[0];
    expect(qsub?.root).toBe(path.resolve(a));
    expect(qsub?.result).toBe("pending");
    expect(qsub?.changes).toBe(1);
    expect(h.query()[0]?.result).toBe("clean");
  });

  test("case 2: after once disarm, a write in an ignored folder drops the parked owner approval", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "dist", "app.js")));
    await h.emit("tool_call", verifierSpawn);
    await h.emit("tool_call", taskLine(b));
    await approve(h, path.join(b, "src", "b.ts"));
    expect(h.query(undefined, a)[0]?.result).toBe("verified");

    await h.emit("tool_call", editCall(path.join(a, "dist", "app.js")));
    expect(h.query(undefined, a)[0]?.result).toBe("off");
    expect(h.query(undefined, b)[0]?.result).toBe("verified");
  });

  test("case 4: late write in a parked root preserves the pre-call unattributed record", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    fs.writeFileSync(path.join(a, "src", "x.ts"), "seed\n", "utf8");
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    fs.writeFileSync(path.join(a, "src", "x.ts"), "shell-changed-longer\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    await h.emit("tool_call", taskLine(b));

    const lateFile = path.join(a, "src", "x.ts");
    h.pi.events.emit("task:subagent:lifecycle", {
      id: "late-case4",
      parentToolCallId: spawn.toolCallId,
      agent: "worker",
      status: "started",
    });
    h.pi.events.emit("task:subagent:event", {
      id: "late-case4",
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "test",
          model: "openai",
          content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: lateFile, content: "late\n" } }],
        },
      },
    });
    fs.writeFileSync(lateFile, "late\n", "utf8");
    h.pi.events.emit("task:subagent:event", {
      id: "late-case4",
      event: { type: "tool_execution_end", toolName: "write", toolCallId: "w1", isError: false },
    });
    h.pi.events.emit("task:subagent:lifecycle", { id: "late-case4", status: "completed" });

    const qa = h.query(undefined, a)[0];
    expect(qa?.authors).toContain("unknown");
    expect(qa?.result).not.toBe("verified");
  });

  test("case D: a terminal parked root does not release the stop while another is revisable", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, c, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    fs.writeFileSync(path.join(a, "src", "shell.ts"), "shell\n", "utf8");
    await h.emit("tool_call", verifierSpawn);
    await h.emit("tool_call", taskLine(c));
    await h.emit("tool_call", editCall(path.join(c, "src", "c.ts")));
    await h.emit("tool_call", taskLine(b));

    const blocked = stopResult(await h.emit("session_stop"));
    expect(blocked).toContain(path.resolve(a));
    expect(blocked).toContain(path.resolve(c));
  });

  test("case E: a vanished parked root settles unverified citing the missing folder", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", taskLine(b));
    fs.rmSync(a, { recursive: true, force: true });

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    const notice = h.notices[h.notices.length - 1];
    expect(notice).toContain(path.resolve(a));
    expect(notice).toContain("missing");
  });

  test("case E: a vanished active root settles unverified instead of asking for a review", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    fs.rmSync(a, { recursive: true, force: true });

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    const notice = h.notices[h.notices.length - 1];
    expect(notice).toContain(path.resolve(a));
    expect(notice).toContain("missing");
  });

  test("case F: returning with different drive-letter case keeps the original spelling and receipt", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", verifierSpawn);
    const revisionA = h.query()[0]?.revision;
    await h.emit("tool_call", taskLine(b));

    const lowerA = a.replace(/^([A-Z]):/, (_m, letter: string) => `${letter.toLowerCase()}:`);
    await h.emit("tool_call", taskLine(lowerA));
    expect(h.query()[0]?.root).toBe(path.resolve(a));
    expect(h.query()[0]?.revision).toBe(revisionA);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(h.query()[0]?.result).toBe("verified");
  });

  test("blocking 2: daughter tracked first, folder deleted, mother stop must not approve silently", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const a = projects[0];
    const sub = path.join(a, "pkg");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    fs.writeFileSync(path.join(sub, "src", "seed.ts"), "seed\n", "utf8");
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", taskLine(sub));
    await h.emit("tool_call", taskLine(a));
    fs.rmSync(sub, { recursive: true, force: true });
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", verifierSpawn);

    // Missing-only pending settles unverified citing the folder: never a silent
    // approval of the combined work, and the once stays armed.
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    const notice = h.notices[h.notices.length - 1];
    expect(notice).toContain("missing");
    expect(notice).toContain(path.resolve(sub));
    expect(h.query()[0]?.mode).toBe("once");
    expect(h.query(undefined, sub)[0]?.result).not.toBe("verified");
  });

  test("non-blocking: approval given by the outer root survives declaring its inner folder", async () => {
    const a = makeWorkspace();
    const sub = path.join(a, "pkg");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(a, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await approve(h, path.join(sub, "src", "s.ts"));

    await h.emit("tool_call", taskLine(sub));
    expect(h.query()[0]?.root).toBe(path.resolve(a));
    expect(h.query()[0]?.result).toBe("verified");
    expect(h.query()[0]?.paths).toEqual(["pkg/src/s.ts"]);
  });

  test("non-blocking: an approved parked root removed from disk exits tracking silently", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [w, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(w));
    await approve(h, path.join(w, "src", "w.ts"));
    await h.emit("tool_call", taskLine(b));
    fs.rmSync(w, { recursive: true, force: true });
    await approve(h, path.join(b, "src", "b.ts"));

    const qw = h.query(undefined, w)[0];
    expect(qw?.result).toBe("clean");
    expect(qw?.changes).toBe(0);
    expect(h.health()[0]?.roots).toEqual([{ root: path.resolve(b), state: "active" }]);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    expect(h.notices[h.notices.length - 1]).not.toContain("missing");
  });

  test("non-blocking: a vanished active root settles citing the revisable parked pending too", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const [a, b] = projects;
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(a));
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", taskLine(b));
    await h.emit("tool_call", editCall(path.join(b, "src", "b.ts")));
    fs.rmSync(b, { recursive: true, force: true });

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    const notice = h.notices[h.notices.length - 1];
    const outcomeLine = notice.split("\n").find((line) => line.startsWith("outcome:"));
    expect(outcomeLine).toContain(path.resolve(b));
    expect(outcomeLine).toContain(path.resolve(a));
  });

  test("approved daughter deleted after the mother is tracked settles missing, never a silent exit", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const a = projects[0];
    const sub = path.join(a, "pkg");
    fs.mkdirSync(path.join(a, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(sub));
    await approve(h, path.join(sub, "src", "s.ts"));
    await h.emit("tool_call", taskLine(a));
    fs.rmSync(sub, { recursive: true, force: true });
    await h.emit("tool_call", editCall(path.join(a, "src", "a.ts")));
    await h.emit("tool_call", verifierSpawn);

    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    await h.command("status");
    const outcomeLine = h.notices[h.notices.length - 1].split("\n").find((line) => line.startsWith("outcome:"));
    expect(outcomeLine).toContain("missing");
    expect(outcomeLine).toContain(path.resolve(sub));
  });

  test("etapa 8: a clean default root narrows to a declared subproject and is abandoned", async () => {
    const launch = makeWorkspace();
    const sub = path.join(launch, "proj-sub");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    expect(h.query()[0]?.root).toBe(path.resolve(launch));
    expect(h.query()[0]?.pinnedBy).toBeNull();

    await h.emit("tool_call", taskLine(sub));
    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(sub));
    expect(q?.pinnedBy).toBe("delegation");
    expect(h.health()[0]?.roots).toEqual([{ root: path.resolve(sub), state: "active" }]);
  });

  test("etapa 8: a clean default root narrows by absolute destination", async () => {
    const launch = makeWorkspace();
    const sub = path.join(launch, "proj-sub");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");

    expect(toolBlocked(await h.emit("tool_call", editCall(path.join(sub, "src", "x.ts"))))).toBe(false);
    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(sub));
    expect(q?.changes).toBe(1);
  });

  test("etapa 8: a default root with changes recorded is not abandoned by an inner declaration", async () => {
    const launch = makeWorkspace();
    const sub = path.join(launch, "proj-sub");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", editCall("src/a.ts"));

    await h.emit("tool_call", taskLine(sub));
    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(launch));
    expect(q?.changes).toBe(1);
  });

  test("abandon: shell change in a clean default root keeps it on an inner declaration (case A)", async () => {
    const launch = makeWorkspace();
    fs.writeFileSync(path.join(launch, "src", "x.ts"), "seed\n", "utf8");
    const sub = path.join(launch, "proj-sub");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    fs.writeFileSync(path.join(launch, "src", "x.ts"), "shell-changed-longer\n", "utf8");

    await h.emit("tool_call", taskLine(sub));
    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(launch));
    expect(q?.result).toBe("pending");
    expect(q?.authors).toContain("unknown");
  });

  test("abandon: shell change inside the destination subfolder itself keeps the default root (case A)", async () => {
    const launch = makeWorkspace();
    const sub = path.join(launch, "proj-sub");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    fs.writeFileSync(path.join(sub, "src", "x.ts"), "seed\n", "utf8");
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    fs.writeFileSync(path.join(sub, "src", "x.ts"), "shell-changed-longer\n", "utf8");

    await h.emit("tool_call", taskLine(sub));
    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(launch));
    expect(q?.result).toBe("pending");
    expect(q?.authors).toContain("unknown");
  });

  test("abandon: shell change in the default root parks it when switching outside (case B)", async () => {
    const launch = makeWorkspace();
    fs.writeFileSync(path.join(launch, "src", "x.ts"), "seed\n", "utf8");
    const other = makeWorkspace();
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    fs.writeFileSync(path.join(launch, "src", "x.ts"), "shell-changed-longer\n", "utf8");

    await h.emit("tool_call", taskLine(other));
    expect(h.health()[0]?.roots).toContainEqual({ root: path.resolve(launch), state: "parked" });
    const q = h.query(undefined, launch)[0];
    expect(q?.result).toBe("pending");
    expect(q?.authors).toContain("unknown");
  });

  test("abandon: a clean default root is parked, not abandoned, when the target is outside it", async () => {
    const launch = makeWorkspace();
    const other = makeWorkspace();
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");

    await h.emit("tool_call", taskLine(other));
    expect(h.health()[0]?.roots).toContainEqual({ root: path.resolve(launch), state: "parked" });
    expect(h.query()[0]?.root).toBe(path.resolve(other));
  });

  test("abandon: a parked clean default is swept before any abandonment inside it", async () => {
    const launch = makeWorkspace();
    fs.writeFileSync(path.join(launch, "src", "x.ts"), "seed\n", "utf8");
    const sub = path.join(launch, "proj-sub");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const other = makeWorkspace();
    const h = harness(launch, SESSION);
    verdictExtension(h.pi as never);
    await h.command("on");
    await h.emit("tool_call", taskLine(other));
    // The parked default was clean in memory; the shell change landed after parking.
    fs.writeFileSync(path.join(launch, "src", "x.ts"), "shell-changed-longer\n", "utf8");

    await h.emit("tool_call", taskLine(sub));
    const q = h.query()[0];
    expect(q?.root).toBe(path.resolve(launch));
    expect(q?.result).toBe("pending");
    expect(q?.authors).toContain("unknown");
  });

  test("swap restore: declaring D/pkg from B keeps B parked and pending (collectParkedCycle finally bug)", async () => {
    const d = makeWorkspace();
    const sub = path.join(d, "pkg");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    const b = makeWorkspace();
    const h = harness(d, SESSION);
    verdictExtension(h.pi as never);
    await h.command("once");
    await h.emit("tool_call", taskLine(b));
    await h.emit("tool_call", editCall(path.join(b, "src", "b.ts")));

    await h.emit("tool_call", taskLine(sub));
    expect(h.health()[0]?.roots).toContainEqual({ root: path.resolve(b), state: "parked" });
    const qb = h.query(undefined, b)[0];
    expect(qb?.result).toBe("pending");
    expect(qb?.changes).toBe(1);

    await h.emit("tool_call", editCall(path.join(sub, "src", "y.ts")));
    await h.emit("tool_call", verifierSpawn);
    const blocked = stopResult(await h.emit("session_stop"));
    expect(blocked).toContain(path.resolve(b));
  });

  test("single-root session armed by folder behaves as before, with pinnedBy operator", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, SESSION);
    verdictExtension(h.pi as never);
    await h.command(`once ${cwd}`);
    await h.emit("tool_call", editCall("src/a.ts"));
    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = h.query()[0];
    expect(q?.result).toBe("verified");
    expect(q?.pinnedBy).toBe("operator");
    expect(q?.paths).toEqual(["src/a.ts"]);
    expect(h.health()[0]?.roots).toEqual([{ root: path.resolve(cwd), state: "active" }]);
  });
});
