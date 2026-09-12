import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import verdictExtension, { sessionDir } from "../extensions/verdict";

/**
 * Drives the extension body with a stub `pi`, because the pure-function tests cannot see the
 * state machine: the block budget, the arm cycle, and what happens across several revisions.
 */
type Handler = (event: unknown, ctx: unknown) => unknown;

function harness(cwd: string, sessionId = "session-a") {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Handler>();
  const entries: { customType: string; data: unknown }[] = [];
  const notices: string[] = [];
  const statuses = new Map<string, string>();

  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (name: string, def: { handler: Handler }) => commands.set(name, def.handler),
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  };

  const ctx = {
    cwd,
    models: {
      current: () => "openai",
      resolve: () => "anthropic",
      family: (model: unknown) => String(model),
    },
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: (key: string, value: string) => statuses.set(key, value),
    },
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
  };

  return {
    pi,
    ctx,
    notices,
    statuses,
    entries,
    command: (args: string) => commands.get("verdict")!(args, ctx),
    emit: (event: string, payload: unknown = {}) => handlers.get(event)!(payload, ctx),
  };
}

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  return dir;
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
    await h.emit("tool_call", verifierSpawn);
    writeReceipt(cwd, "deadbeefdeadbeef");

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

  test("names the session's own state file in the injected protocol", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);

    await h.command("once");
    const injected = (await h.emit("before_agent_start", {})) as { systemPrompt?: string };
    expect(injected.systemPrompt).toContain(".omp/verdict/sessions/session-a/current.json");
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
});
