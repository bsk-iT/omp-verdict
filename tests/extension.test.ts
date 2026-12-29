import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import verdictExtension, { sessionDir, UNKNOWN_AUTHOR_LABELS, type VerdictQueryResponse } from "../extensions/verdict";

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
  let confirmCalls = 0;
  let confirmAnswer = true;
  let selectCalls = 0;
  let selectAnswerSet = false;
  let selectAnswer: string | undefined;
  let lastSelectOptions: string[] = [];
  const pi = {
    events: { on: (channel: string, handler: (data: unknown) => void) => {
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
        return spec === "@verifier" ? "anthropic" : spec;
      },
      family: (model: unknown) => String(model),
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
        return confirmAnswer ? UNKNOWN_AUTHOR_LABELS.human : UNKNOWN_AUTHOR_LABELS.cancel;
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
    query: (sessionIdOverride?: string): VerdictQueryResponse[] => {
      const responses: VerdictQueryResponse[] = [];
      busEmit("verdict:query", {
        version: 1,
        sessionId: sessionIdOverride ?? currentSessionId,
        respond: (status: VerdictQueryResponse) => responses.push(status),
      });
      return responses;
    },
    emitRawQuery: (payload: unknown) => busEmit("verdict:query", payload),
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

    const reason = stopResult(await h.emit("session_stop"));
    expect(reason).toContain("not verified");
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

    // A receipt written for B must not settle A.
    await b.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd, "session-b"), "session-b");
    expect(stopResult(await a.emit("session_stop"))).toContain("not verified");

    // Each side settles with its own receipt.
    await a.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, currentRevision(cwd, "session-a"), "session-a");
    expect(stopResult(await a.emit("session_stop"))).toBeUndefined();
    expect(stopResult(await b.emit("session_stop"))).toBeUndefined();
  });

  test("three sessions in one vault cwd each scan only their prompted external project", async () => {
    // Regression: the cwd is a vault, so scanning it would capture notes and neighbouring
    // projects. The root selected from the prompt is the only tree a session may report,
    // and changes made through bash/task must reach current.json before the verifier runs.
    const { vault, projects } = makeVaultWithProjects();

    for (const [index, project] of projects.entries()) {
      const sessionId = `external-${index}`;
      const h = harness(vault, sessionId);
      verdictExtension(h.pi as never);

      await h.command("once");
      const promptProject = project.includes(" ") ? `"${project}"` : project;
      await h.emit("before_agent_start", { prompt: `work on ${promptProject} please` });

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

      // The harness verifier already observed a passing receipt, so this stop settles.
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
      const afterStop = currentState(vault, sessionId);
      expect(afterStop.root).toBe(path.resolve(project));
      expect([...(afterStop.paths as string[])].sort()).toEqual([
        "src/bash.ts",
        "src/declared.ts",
        "src/task.ts",
      ]);

      writeReceipt(vault, currentRevision(vault, sessionId), sessionId);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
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

    await a.command("once");
    await a.emit("before_agent_start", { prompt: `work on ${projects[0]}` });
    await b.command("once");
    await b.emit("before_agent_start", { prompt: `work on ${projects[1]}` });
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
      await h.emit("before_agent_start", { prompt: `Projeto: "${project}"` });
      await h.command("on");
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
    expect(stopResult(await resumed.emit("session_stop"))).toBeDefined();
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
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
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

  test("blocks bash and task while no root is selected, including after an ambiguous prompt", async () => {
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command("once");

    expect(
      toolBlocked(await h.emit("tool_call", { toolName: "bash", input: { command: "ls" } })),
    ).toBe(true);

    // Two existing folders in one prompt select neither: the folder must be picked first.
    await h.emit("before_agent_start", {
      prompt: `compare ${projects[0]} with ${projects[1]}`,
    });

    expect(
      toolBlocked(await h.emit("tool_call", { toolName: "bash", input: { command: "ls" } })),
    ).toBe(true);
    expect(
      toolBlocked(
        await h.emit("tool_call", {
          toolName: "task",
          input: { tasks: [{ agent: "worker", task: "edit" }] },
        }),
      ),
    ).toBe(true);
    expect(toolBlocked(await h.emit("tool_call", verifierSpawn))).toBe(true);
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

  test("prompt root casing does not make the same directory ambiguous on Windows", async () => {
    if (process.platform !== "win32") return;
    const { vault, projects } = makeVaultWithProjects();
    const h = harness(vault, SESSION);
    verdictExtension(h.pi as never);

    await h.command("on");
    await h.emit("before_agent_start", { prompt: `work on ${projects[0]}` });
    await h.emit("tool_call", editCall(path.join(projects[0], "src", "a.ts")));

    const differentlyCased = projects[0].replace(/[a-z]/g, (ch) => ch.toUpperCase());
    await h.emit("before_agent_start", { prompt: `work on ${differentlyCased}` });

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
    });
  });

  test("needs-project without a root and when the prompt is ambiguous", async () => {
    const vaultCase = makeVaultWithProjects();
    const hv = harness(vaultCase.vault);
    verdictExtension(hv.pi as never);
    await hv.emit("session_start");
    await hv.command("on");
    const noRoot = only(hv.query());
    expect(noRoot.result).toBe("needs-project");
    expect(noRoot.root).toBeNull();

    const ambiguousCase = makeVaultWithProjects();
    const ha = harness(ambiguousCase.vault);
    verdictExtension(ha.pi as never);
    await ha.emit("session_start");
    await ha.emit("before_agent_start", {
      prompt: `"${ambiguousCase.projects[0]}" "${ambiguousCase.projects[1]}"`,
    });
    await ha.command("on");
    const ambiguous = only(ha.query());
    expect(ambiguous.result).toBe("needs-project");
    expect(ambiguous.root).toBeNull();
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

  test("paths is empty while A is changed without a new approval, and returns when that change is approved", async () => {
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

    await h.emit("tool_call", verifierSpawn);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    const reapproved = only(h.query());
    expect(reapproved.result).toBe("verified");
    expect(reapproved.paths).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("paths includes a file deleted before approval, and one deleted after a prior approval", async () => {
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
    expect(q.result).toBe("verified");
    expect(fs.existsSync(path.join(cwd, "src", "a.ts"))).toBe(false);
    expect(q.paths).toEqual(["src/a.ts", "src/b.ts"]);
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
    await h2.emit("before_agent_start", { prompt: cwd });
    const switched = only(h2.query());
    expect(switched.result).toBe("off");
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
      await h.emit("before_agent_start", { prompt: other });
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

      expect(stopResult(await h.emit("session_stop"))).toBeDefined();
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

  test("prompt root after a once approval drops the remembered approval only for another root", async () => {
    {
      const cwd = makeWorkspace();
      const other = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      await approveTurn(h, cwd);
      await h.emit("before_agent_start", { prompt: other });
      expect(only(h.query()).result).toBe("off");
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
      fs.writeFileSync(target, "changed\n", "utf8");
      // Whole-millisecond stamp: restoring it below reproduces the mtime exactly.
      const fixed = new Date(1700000000000);
      fs.utimesSync(target, fixed, fixed);
      await h.emit("tool_call", verifierSpawn);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      const approvedCtime = fs.statSync(target).ctimeMs;
      // ctimeMs tick is coarse and ctime cannot be set via utimes, so swap until the
      // stamp actually moves (real filesystem clock; no timer can fake it).
      for (let attempt = 0; attempt < 1000 && fs.statSync(target).ctimeMs === approvedCtime; attempt++) {
        fs.writeFileSync(target, "CHANGED\n", "utf8");
        fs.utimesSync(target, fixed, fixed);
      }
      expect(fs.statSync(target).ctimeMs).not.toBe(approvedCtime);

      // Any stamp diff is a change: armed, it enters the revision unattributed (pending);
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
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed\n", "utf8");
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

  test("a swap after the receipt blocks query and stop, and re-verifying approves after confirmation", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      const { target, fixed } = await receiptWithFixedMtime(h, cwd);

      swapPreservingMtime(target, fixed);

      const q = only(h.query());
      expect(q.result).toBe("pending");
      expect(q.reason).toContain("unattributed changes");

      const reason = stopResult(await h.emit("session_stop"));
      expect(reason).toBeDefined();
      expect(reason).toContain("not verified");

      // The swap is unattributed, so re-verification asks once and then covers it.
      const confirmsBefore = h.selectCount();
      await h.emit("tool_call", verifierSpawn);
      expect(h.selectCount()).toBe(confirmsBefore + 1);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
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

  test("a swap of an undeclared file after the receipt enters the re-verified revision paths", async () => {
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
      expect(stopResult(await h.emit("session_stop"))).toBeDefined();

      await h.emit("tool_call", verifierSpawn);
      expect(currentState(cwd).paths).toContain("src/b.ts");
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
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
        const target = path.join(cwd, "src", "a.ts");
        fs.writeFileSync(target, "changed\n", "utf8");
        const fixed = new Date(1700000000000);
        fs.utimesSync(target, fixed, fixed);

        const v1 = await h.verifierSpawnManual();
        swapPreservingMtime(target, fixed);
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
      fs.writeFileSync(path.join(cwd, "src", "a.ts"), "changed\n", "utf8");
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

      expect(only(h.query()).result).toBe("pending");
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

  test("a file created by write, deleted by shell, approved, then recreated by shell is pending", async () => {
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
      // Armed `on` collects it as unattributed (pending); disarmed `once` just drops the approval (off).
      expect(only(h.query()).result).toBe(mode === "once" ? "off" : "pending");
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

  test("reset re-primes the base: an external file after reset is pending and reviewed", async () => {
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

  test("case-only rename with same-size swap and restored mtime drops approval and re-verifies once in paths", async () => {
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
    expect(stopResult(await h.emit("session_stop"))).toBeDefined();

    const selectsBefore = h.selectCount();
    await h.emit("tool_call", verifierSpawn);
    expect(h.selectCount()).toBe(selectsBefore + 1);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
    expect(only(h.query()).paths).toEqual(["src/A.ts"]);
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

  test("alternating subagents on the same file and a human-confirmed edit keep single authorship records", async () => {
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
      expect(h.selectCount()).toBe(1);

      await h.emit("tool_call", editCall("src/b.ts"));
      const q = only(h.query());
      expect(q.authors).toContain("human");
      expect(q.authors).toContain("test/openai");
      await h.emit("tool_call", verifierSpawn);
      expect(h.selectCount()).toBe(1);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();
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

  test("same-family main review needs acceptance, approves with it and is marked non-independent", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);

      const confirmsBefore = h.confirmCount();
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
      expect(h.confirmCount()).toBe(confirmsBefore + 1);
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

  test("same-family main review is blocked on refusal and without UI", async () => {
    {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command("once");
      h.setConfirmAnswer(false);
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
      expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    }
    {
      const cwd = makeWorkspace();
      const h = harness(cwd, SESSION, { hasUI: false });
      verdictExtension(h.pi as never);
      await h.command("on");
      await h.emit("tool_call", editCall("src/a.ts"));
      await failLatestVerifier(h);
      expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(true);
      expect(h.confirmCount()).toBe(0);
      expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    }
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

  test("agent answer: shell formatter approves in once and on, with authors everywhere", async () => {
    for (const mode of ["once", "on"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd);
      verdictExtension(h.pi as never);
      await h.command(mode);
      h.setSelectAnswer(UNKNOWN_AUTHOR_LABELS.agent);

      await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
      fs.writeFileSync(path.join(cwd, "src", "fmt.ts"), "formatted\n", "utf8");
      await h.emit("tool_call", verifierSpawn);

      expect(h.lastSelectOptions()).toContain(UNKNOWN_AUTHOR_LABELS.agent);
      expect(currentState(cwd).authors).toEqual([{ path: "src/fmt.ts", model: "test/openai" }]);
      expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

      const q = only(h.query());
      expect(q.result).toBe("verified");
      expect(q.authors).toContain("test/openai");

      await h.command("status");
      expect(h.notices.at(-1) ?? "").toContain("authors: test/openai");
    }
  });

  test("agent answer: a same-family candidate makes the main fallback ask for acceptance", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    h.setSelectAnswer(UNKNOWN_AUTHOR_LABELS.agent);

    await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
    fs.writeFileSync(path.join(cwd, "src", "fmt.ts"), "formatted\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    h.deliverProviderFailure(spawn, usageLimitMessage);

    const confirmsBefore = h.confirmCount();
    expect(toolBlocked(await mainWriteReceipt(h, cwd))).toBe(false);
    expect(h.confirmCount()).toBe(confirmsBefore + 1);
    expect(stopResult(await h.emit("session_stop"))).toBeUndefined();

    const q = only(h.query());
    expect(q.result).toBe("verified");
    expect(q.reviewer).toBe("main");
    expect(q.independent).toBe(false);
    expect(q.authors).toContain("test/openai");
  });

  test("agent answer: the verifier cannot approve its own shell change through the agent answer", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    h.setSelectAnswer(UNKNOWN_AUTHOR_LABELS.agent);

    await h.emit("tool_call", { toolName: "bash", input: { command: "formatter" } });
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "formatted\n", "utf8");
    const spawn = await h.verifierSpawnManual();
    expect(h.lastSelectOptions()).toContain(UNKNOWN_AUTHOR_LABELS.agent);

    h.deliverVerifierBash(spawn, "src/b.ts");
    h.deliverReceipt(spawn, "pass", spawn.revision);

    expect(stopResult(await h.emit("session_stop"))).toBeDefined();
    expect(only(h.query()).result).toBe("pending");

    let blocked = false;
    try {
      await h.verifierSpawnManual();
    } catch {
      blocked = true;
    }
    expect(blocked).toBe(true);
    expect(h.lastSelectOptions()).not.toContain(UNKNOWN_AUTHOR_LABELS.agent);
  });
});
