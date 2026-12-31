import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import verdictExtension from "../extensions/verdict";

/**
 * End-to-end authorship contract, driven through the extension surface only: parent
 * `tool_call`s for the coordinator, the `task:subagent:*` parent bus for subagents, real
 * files on disk, and `session_stop` as the gate. Assertions read gate decisions and
 * `current.json` data, never message text.
 *
 * Fake catalog: a model's provider doubles as its family token, so two models of one
 * provider are same-family and models of different providers are not. `models.resolve`
 * accepts `@verifier` and `provider/id` strings, like the real facade.
 */
type Handler = (event: unknown, ctx: unknown) => unknown;
type BusListener = (data: unknown) => void;
type ModelSpec = { provider: string; id: string };
type Author = { path: string; model: string | null };
type State = { revision: string; paths: string[]; authors: Author[]; candidates: string[]; candidateUnknown: boolean };

type HarnessState = {
  currentModel: ModelSpec;
  verifierRoleModel: ModelSpec;
  hasUI: boolean;
  confirmAnswers: boolean[];
  confirmCalls: number;
  selectAnswers: (string | undefined)[];
  selectCalls: number;
  selectOptions: string[][];
  runningJobs: unknown[];
  onConfirm?: () => void;
  onSelect?: () => void;
};
type Harness = {
  pi: unknown;
  ctx: unknown;
  state: HarnessState;
  entries: { customType: string; data: unknown }[];
  emit: (event: string, payload: unknown) => Promise<unknown>;
  emitBus: (channel: string, data: unknown) => void;
  command: (args: string) => unknown;
  setCoordinator: (provider: string, id: string) => void;
};

const SESSION = "session-a";

let seq = 0;
const nextId = (prefix: string): string => `${prefix}-${++seq}`;

const modelObj = (spec: ModelSpec) => ({
  provider: spec.provider,
  id: spec.id,
  toString: () => `${spec.provider}/${spec.id}`,
});

function harness(
  cwd: string,
  opts: {
    coordinator?: ModelSpec;
    verifierRole?: ModelSpec;
    hasUI?: boolean;
    confirmAnswers?: boolean[];
    selectAnswers?: (string | undefined)[];
  } = {},
): Harness {
  const state = {
    currentModel: opts.coordinator ?? { provider: "openai", id: "gpt-coord" },
    verifierRoleModel: opts.verifierRole ?? { provider: "anthropic", id: "claude-role" },
    hasUI: opts.hasUI ?? true,
    confirmAnswers: [...(opts.confirmAnswers ?? [])],
    confirmCalls: 0,
    selectAnswers: [...(opts.selectAnswers ?? [])],
    selectCalls: 0,
    selectOptions: [],
    runningJobs: [],
    onConfirm: undefined,
    onSelect: undefined,
  };
  const handlers = new Map<string, Handler[]>();
  const busListeners = new Map<string, BusListener[]>();
  const commands = new Map<string, Handler>();
  const entries: { customType: string; data: unknown }[] = [];

  const emitBus = (channel: string, data: unknown): void => {
    for (const listener of busListeners.get(channel) ?? []) listener(data);
  };
  const eventsBus = {
    on: (channel: string, listener: BusListener) => {
      const list = busListeners.get(channel) ?? [];
      list.push(listener);
      busListeners.set(channel, list);
      return () => {};
    },
    emit: emitBus,
  };

  const familyOf = (model: unknown): string => {
    if (typeof model === "string") return model.split("/")[0] ?? model;
    const provider = (model as ModelSpec | null)?.provider;
    return typeof provider === "string" ? provider : "";
  };
  const resolveModel = (spec: unknown): unknown => {
    if (spec === "@verifier") return modelObj(state.verifierRoleModel);
    if (typeof spec === "string" && spec.includes("/")) {
      const [provider, ...rest] = spec.split("/");
      return modelObj({ provider, id: rest.join("/") });
    }
    return spec;
  };

  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand: (name: string, def: { handler: Handler }) => commands.set(name, def.handler),
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    events: eventsBus,
  };

  const ctx = {
    cwd,
    getAsyncJobSnapshot: () => ({ running: state.runningJobs, recent: [], delivery: {} }),
    get hasUI() {
      return state.hasUI;
    },
    get model() {
      return modelObj(state.currentModel);
    },
    models: {
      current: () => modelObj(state.currentModel),
      resolve: resolveModel,
      family: familyOf,
      list: () => [modelObj(state.currentModel), modelObj(state.verifierRoleModel)],
    },
    ui: {
      get hasUI() {
        return state.hasUI;
      },
      notify: () => {},
      setStatus: () => {},
      confirm: async () => {
        state.confirmCalls += 1;
        state.onConfirm?.();
        return state.confirmAnswers.shift() ?? false;
      },
      select: async (_title: string, options: unknown[]) => {
        state.selectCalls += 1;
        state.selectOptions.push(
          options.map((option) =>
            typeof option === "string" ? option : String((option as { label?: unknown } | null)?.label ?? "")
          ),
        );
        state.onSelect?.();
        state.onConfirm?.();
        if (state.selectAnswers.length) return state.selectAnswers.shift();
        return undefined;
      },
    },
    sessionManager: { getSessionId: () => SESSION, getBranch: () => [] },
    agent: { kind: "main" },
  };

  const emit = async (event: string, payload: unknown): Promise<unknown> => {
    let out: unknown;
    for (const handler of handlers.get(event) ?? []) {
      const result = await handler(payload, ctx);
      if (result !== undefined) out = result;
    }
    return out;
  };

  return {
    pi,
    ctx,
    state,
    entries,
    emit,
    emitBus,
    command: (args: string) => commands.get("verdict")!(args, ctx),
    setCoordinator: (provider: string, id: string) => {
      state.currentModel = { provider, id };
    },
  };
}

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-authorship-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  return dir;
}

const stateDir = (cwd: string): string => path.join(cwd, ".omp", "verdict", "sessions", SESSION);
const statePath = (cwd: string): string => path.join(stateDir(cwd), "current.json");
const receiptPath = (cwd: string): string => path.join(stateDir(cwd), "receipt.json");

function readState(cwd: string): State {
  const raw = JSON.parse(fs.readFileSync(statePath(cwd), "utf8")) as Partial<State>;
  return {
    revision: raw.revision ?? "",
    paths: raw.paths ?? [],
    authors: raw.authors ?? [],
    candidates: raw.candidates ?? [],
    candidateUnknown: raw.candidateUnknown ?? false,
  };
}

const authorOf = (cwd: string, file: string): string | null | undefined =>
  readState(cwd).authors.find((a) => a.path === file)?.model;

function writeDisk(cwd: string, rel: string, content = "changed\n"): void {
  const target = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

/** Coordinator write: a parent `tool_call`, then the real file lands. */
async function parentWrite(h: Harness, cwd: string, rel: string, content = "changed\n"): Promise<void> {
  const call = { toolName: "write", toolCallId: nextId("call"), input: { path: rel, content } };
  const { provider, id } = h.state.currentModel;
  await h.emit("message_end", { message: {
    role: "assistant", provider, model: id,
    content: [{ type: "toolCall", id: call.toolCallId, name: call.toolName, arguments: call.input }],
  } });
  await h.emit("tool_call", call);
  writeDisk(cwd, rel, content);
  await h.emit("tool_result", { ...call, isError: false });
}

/** Coordinator tool call: issuing message, `tool_call`, optional disk effect, `tool_result`. */
async function parentCall(
  h: Harness,
  cwd: string,
  tool: string,
  input: unknown,
  apply?: () => void,
): Promise<void> {
  const call = { toolName: tool, toolCallId: nextId("call"), input };
  const { provider, id } = h.state.currentModel;
  await h.emit("message_end", { message: {
    role: "assistant", provider, model: id,
    content: [{ type: "toolCall", id: call.toolCallId, name: tool, arguments: input }],
  } });
  await h.emit("tool_call", call);
  apply?.();
  await h.emit("tool_result", { ...call, isError: false });
}

/** Parent `task` spawn. Returns the toolCallId the bus lifecycle must name. */
async function spawn(h: Harness, agent: string): Promise<string> {
  const toolCallId = nextId("task");
  await h.emit("tool_call", {
    toolName: "task",
    toolCallId,
    input: { context: "work", tasks: [{ agent, task: "do it" }] },
  });
  return toolCallId;
}

type BusCall = {
  agent: string;
  taskCallId: string;
  provider: string;
  model: string;
  tool: string;
  input: Record<string, string>;
  isError?: boolean;
  apply?: () => void;
};

/** One subagent tool call on the parent bus: lifecycle, issuing message, execution end. */
function busCall(h: Harness, call: BusCall): void {
  const subId = nextId("sub");
  h.emitBus("task:subagent:lifecycle", { id: subId, agent: call.agent, status: "started", parentToolCallId: call.taskCallId });
  const callId = nextId("tc");
  h.emitBus("task:subagent:event", {
    id: subId,
    event: {
      type: "message_end",
      message: {
        role: "assistant",
        provider: call.provider,
        model: call.model,
        content: [{ type: "toolCall", id: callId, name: call.tool, arguments: call.input }],
      },
    },
  });
  call.apply?.();
  h.emitBus("task:subagent:event", {
    id: subId,
    event: { type: "tool_execution_end", toolName: call.tool, toolCallId: callId, isError: call.isError === true },
  });
}

/**
 * Spawn a subagent and run one of its tool calls on the bus. With `apply` omitted the
 * file never lands on disk, as when the tool failed.
 */
async function subagentCall(
  h: Harness,
  call: Omit<BusCall, "taskCallId" | "agent"> & { agent?: string },
): Promise<void> {
  const taskCallId = await spawn(h, call.agent ?? "worker");
  busCall(h, { ...call, agent: call.agent ?? "worker", taskCallId });
}

async function subagentWrite(
  h: Harness,
  cwd: string,
  opts: { provider: string; model: string; rel: string; content?: string; edit?: boolean; isError?: boolean; agent?: string },
): Promise<void> {
  const content = opts.content ?? "changed\n";
  await subagentCall(h, {
    agent: opts.agent,
    provider: opts.provider,
    model: opts.model,
    tool: opts.edit ? "edit" : "write",
    input: opts.edit ? { input: `[${opts.rel}#1A2B]\nPUT >$:\n+${content}` } : { path: opts.rel, content },
    isError: opts.isError,
    apply: opts.isError ? undefined : () => writeDisk(cwd, opts.rel, content),
  });
}

/** Spawn the verifier and let it write the exact session receipt for the current revision. */
async function runVerifier(h: Harness, cwd: string, effective: ModelSpec): Promise<void> {
  const taskCallId = await spawn(h, "verifier");
  const content = `${JSON.stringify({ revision: readState(cwd).revision, verdict: "pass", checks: ["bun test"] }, null, 2)}\n`;
  busCall(h, {
    agent: "verifier",
    taskCallId,
    provider: effective.provider,
    model: effective.id,
    tool: "write",
    input: { path: receiptPath(cwd), content },
    apply: () => {
      fs.mkdirSync(stateDir(cwd), { recursive: true });
      fs.writeFileSync(receiptPath(cwd), content, "utf8");
    },
  });
}

/** First (and only) gate check of the turn: true when `session_stop` blocks. */
async function stopBlocked(h: Harness): Promise<boolean> {
  const result = await h.emit("session_stop", {});
  return (result as { decision?: string } | undefined)?.decision === "block";
}

/** Arm, then prime the tree snapshot so a later bare filesystem change reads as escaped. */
async function armWithSnapshot(h: Harness): Promise<void> {
  await h.command("once");
  await h.emit("tool_call", { toolName: "bash", toolCallId: nextId("call"), input: { command: "true" } });
}

describe("authorship gate", () => {
  test("coordinator shares the @verifier family but the delegate does not: passes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "anthropic", id: "claude-coord" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);

    await h.command("once");
    expect(fs.existsSync(statePath(cwd))).toBe(true);

    await subagentWrite(h, cwd, { provider: "openai", model: "gpt-worker", rel: "src/a.ts" });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/a.ts", model: "openai/gpt-worker" }]);
  });

  test("delegate shares the effective verifier family: blocks even though @verifier differs", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-coord" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await subagentWrite(h, cwd, { provider: "openai", model: "gpt-worker", rel: "src/a.ts" });
    // The role points at anthropic, but this verifier actually ran on an openai model.
    await runVerifier(h, cwd, { provider: "openai", id: "gpt-verifier-effective" });

    expect(await stopBlocked(h)).toBe(true);
    expect(authorOf(cwd, "src/a.ts")).toBe("openai/gpt-worker");
  });

  test("sonic generation delegate is recorded with its effective model and passes against another family", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-coord" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await subagentWrite(h, cwd, { agent: "sonic", provider: "openai", model: "sonic-gen", rel: "src/gen.ts" });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/gen.ts", model: "openai/sonic-gen" }]);
  });

  test("sonic generation delegate sharing the effective verifier family is vetoed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-coord" },
      verifierRole: { provider: "openai", id: "gpt-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await subagentWrite(h, cwd, { agent: "sonic", provider: "anthropic", model: "claude-sonic-gen", rel: "src/gen.ts" });
    // The role points at openai, but this verifier actually ran on an anthropic model.
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier-effective" });

    expect(await stopBlocked(h)).toBe(true);
    expect(authorOf(cwd, "src/gen.ts")).toBe("anthropic/claude-sonic-gen");
  });

  test("scout bulk-read delegate that only reads is never an author", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-coord" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await parentWrite(h, cwd, "src/real.ts", "real\n");
    await subagentCall(h, {
      agent: "scout",
      provider: "openai",
      model: "scout-model",
      tool: "read",
      input: { path: "src/real.ts" },
    });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/real.ts", model: "openai/gpt-coord" }]);
  });

  test("mixed authors survive a coordinator model switch, each with its effective model", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-one" },
      verifierRole: { provider: "google", id: "gemini-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await parentWrite(h, cwd, "src/a.ts", "a\n");
    await subagentWrite(h, cwd, { provider: "anthropic", model: "claude-worker", rel: "src/b.ts", edit: true });
    h.setCoordinator("google", "gemini-two");
    await parentWrite(h, cwd, "src/c.ts", "c\n");

    await runVerifier(h, cwd, { provider: "xai", id: "grok-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    const authors = readState(cwd).authors;
    expect(authors).toHaveLength(3);
    expect(authors).toEqual(
      expect.arrayContaining([
        { path: "src/a.ts", model: "openai/gpt-one" },
        { path: "src/b.ts", model: "anthropic/claude-worker" },
        { path: "src/c.ts", model: "google/gemini-two" },
      ]),
    );
  });

  test("a matching earlier contributor vetoes a later different author on the same file", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");
    await parentWrite(h, cwd, "src/a.ts");
    await subagentWrite(h, cwd, { provider: "anthropic", model: "claude-worker", rel: "src/a.ts", content: "second" });
    await runVerifier(h, cwd, { provider: "openai", id: "gpt-reviewer" });
    expect(await stopBlocked(h)).toBe(true);
    expect(h.state.selectCalls).toBe(0);
  });

  test("a failed write and a read are not authors", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-one" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await parentWrite(h, cwd, "src/real.ts", "real\n");
    await subagentWrite(h, cwd, { provider: "openai", model: "gpt-worker", rel: "src/failed.ts", isError: true });
    await subagentCall(h, {
      provider: "openai",
      model: "gpt-worker",
      tool: "read",
      input: { path: "src/real.ts" },
    });

    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/real.ts", model: "openai/gpt-one" }]);
    expect(readState(cwd).paths).toEqual(["src/real.ts"]);
  });

  test("an unknown-author change is reviewed without any question and settles unverified", async () => {
    for (const hasUI of [true, false]) {
      const cwd = makeWorkspace();
      const h = harness(cwd, { hasUI });
      verdictExtension(h.pi as never);
      await armWithSnapshot(h);

      writeDisk(cwd, "src/unknown.ts");
      await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

      expect(h.state.selectCalls).toBe(0);
      // Unverified settles without blocking the turn again over missing authorship.
      expect(await stopBlocked(h)).toBe(false);
      expect(authorOf(cwd, "src/unknown.ts")).toBeNull();
      expect(readState(cwd).candidates).toEqual([]);
    }
  });

  test("a second unknown change is also reviewed and stays unverified, never asked", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, { hasUI: true });
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    writeDisk(cwd, "src/first.ts");
    await spawn(h, "verifier");
    expect(h.state.selectCalls).toBe(0);

    writeDisk(cwd, "src/second.ts");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/first.ts")).toBeNull();
    expect(authorOf(cwd, "src/second.ts")).toBeNull();
    expect(h.state.selectCalls).toBe(0);
  });

  test("a receipt on disk with no observed verifier writer model never passes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-one" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await parentWrite(h, cwd, "src/a.ts", "a\n");

    // The verifier spawn starts, but no bus write ever shows its effective model.
    const taskCallId = await spawn(h, "verifier");
    h.emitBus("task:subagent:lifecycle", {
      id: nextId("sub"),
      agent: "verifier",
      status: "started",
      parentToolCallId: taskCallId,
    });
    const content = `${JSON.stringify({ revision: readState(cwd).revision, verdict: "pass", checks: ["bun test"] }, null, 2)}\n`;
    fs.writeFileSync(receiptPath(cwd), content, "utf8");

    expect(await stopBlocked(h)).toBe(true);
    expect(authorOf(cwd, "src/a.ts")).toBe("openai/gpt-one");
  });

  test("a receipt rewritten by a worker after the verifier write does not approve", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-one" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await parentWrite(h, cwd, "src/a.ts", "a\n");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    const forged = `${JSON.stringify({ revision: readState(cwd).revision, verdict: "pass", checks: ["x"] })}\n`;
    await subagentCall(h, {
      provider: "openai",
      model: "gpt-worker",
      tool: "write",
      input: { path: receiptPath(cwd), content: forged },
      apply: () => {
        fs.writeFileSync(receiptPath(cwd), forged, "utf8");
      },
    });

    expect(await stopBlocked(h)).toBe(true);
  });

  test("a scan record is replaced when the attributed event lands after the scan", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, { hasUI: true });
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    // The worker call starts, its write lands, a scan records it provisionally, and only
    // then does the execution-end event arrive: the event replaces that provisional.
    const workerTask = await spawn(h, "worker");
    const subId = nextId("sub");
    const callId = nextId("tc");
    h.emitBus("task:subagent:lifecycle", { id: subId, agent: "worker", status: "started", parentToolCallId: workerTask });
    h.emitBus("task:subagent:event", {
      id: subId,
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-worker",
          content: [{ type: "toolCall", id: callId, name: "write", arguments: { path: "src/race.ts", content: "changed\n" } }],
        },
      },
    });
    writeDisk(cwd, "src/race.ts");
    await spawn(h, "verifier");
    expect(h.state.selectCalls).toBe(0);

    h.emitBus("task:subagent:event", {
      id: subId,
      event: { type: "tool_execution_end", toolName: "write", toolCallId: callId, isError: false },
    });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/race.ts", model: "openai/gpt-worker" }]);
    expect(h.state.selectCalls).toBe(0);
  });

  test("an attributed event landing after the scan still faces the family veto", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, { hasUI: true });
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    // The worker call starts and its write lands before the scan records it; the
    // execution-end event arriving after the scan replaces the provisional record,
    // and the replaced author is then vetoed like any attributed author.
    const workerTask = await spawn(h, "worker");
    const subId = nextId("sub");
    const callId = nextId("tc");
    h.emitBus("task:subagent:lifecycle", { id: subId, agent: "worker", status: "started", parentToolCallId: workerTask });
    h.emitBus("task:subagent:event", {
      id: subId,
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-worker",
          content: [{ type: "toolCall", id: callId, name: "write", arguments: { path: "src/race.ts", content: "changed\n" } }],
        },
      },
    });
    writeDisk(cwd, "src/race.ts");
    await spawn(h, "verifier");
    expect(h.state.selectCalls).toBe(0);

    h.emitBus("task:subagent:event", {
      id: subId,
      event: { type: "tool_execution_end", toolName: "write", toolCallId: callId, isError: false },
    });
    await runVerifier(h, cwd, { provider: "openai", id: "gpt-verifier" });

    expect(await stopBlocked(h)).toBe(true);
    expect(readState(cwd).authors).toEqual([{ path: "src/race.ts", model: "openai/gpt-worker" }]);
  });

  test("a write landing after a scan is not duplicated by the next scan", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-one" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await subagentWrite(h, cwd, { provider: "openai", model: "gpt-worker", rel: "src/late.ts" });
    await spawn(h, "verifier");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/late.ts", model: "openai/gpt-worker" }]);
  });

  test("repeated verifier spawns never prompt about unattributed changes", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, { hasUI: true });
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    writeDisk(cwd, "src/first.ts");
    await spawn(h, "verifier");
    writeDisk(cwd, "src/second.ts");
    await spawn(h, "verifier");
    await spawn(h, "verifier");

    expect(h.state.selectCalls).toBe(0);
    expect(readState(cwd).paths).toEqual(expect.arrayContaining(["src/first.ts", "src/second.ts"]));
  });

  test("a verifier write without declared content never approves, even with a valid receipt on disk", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "openai", id: "gpt-one" },
      verifierRole: { provider: "anthropic", id: "claude-role" },
    });
    verdictExtension(h.pi as never);
    await h.command("once");

    await parentWrite(h, cwd, "src/a.ts", "a\n");
    const taskCallId = await spawn(h, "verifier");
    const content = `${JSON.stringify({ revision: readState(cwd).revision, verdict: "pass", checks: ["bun test"] })}\n`;
    busCall(h, {
      agent: "verifier",
      taskCallId,
      provider: "anthropic",
      model: "claude-verifier",
      tool: "write",
      input: { path: receiptPath(cwd) },
      apply: () => {
        fs.mkdirSync(stateDir(cwd), { recursive: true });
        fs.writeFileSync(receiptPath(cwd), content, "utf8");
      },
    });

    expect(await stopBlocked(h)).toBe(true);
  });

  test("a malformed assistant message does not break attribution tracking", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await h.command("once");

    await h.emit("message_end", {
      message: { role: "assistant", provider: "openai", model: "gpt-one", content: undefined },
    });
    await h.emit("message_end", {
      message: { role: "assistant", provider: "openai", model: "gpt-one", content: [null, "x"] },
    });

    await parentWrite(h, cwd, "src/a.ts", "a\n");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });
    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/a.ts")).toBe("openai/gpt-coord");
  });

  test("candidates: a subagent shell formatter is recorded as a lead, never as author", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {
      coordinator: { provider: "anthropic", id: "claude-coord" },
    });
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    // The coordinator only delegated (task is read-only): same family as the verifier,
    // so counting it as a candidate would veto a review that should pass.
    await parentCall(h, cwd, "task", { tasks: [{ agent: "worker", task: "format" }] });
    await subagentCall(h, {
      provider: "openai",
      model: "gpt-worker",
      tool: "bash",
      input: { command: "formatter" },
      apply: () => writeDisk(cwd, "src/fmt.ts"),
    });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(h.state.selectCalls).toBe(0);
    // Reviewed by the different-family verifier, but authorship stays unconfirmed:
    // the turn settles unverified instead of blocking or approving.
    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/fmt.ts", model: null }]);
    expect(readState(cwd).candidates).toEqual(["openai/gpt-worker"]);
  });

  test("candidates: a candidate sharing the verifier family still settles unverified", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await subagentCall(h, {
      provider: "openai",
      model: "gpt-worker",
      tool: "bash",
      input: { command: "formatter" },
      apply: () => writeDisk(cwd, "src/fmt.ts"),
    });
    await runVerifier(h, cwd, { provider: "openai", id: "gpt-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/fmt.ts")).toBeNull();
    expect(readState(cwd).candidates).toEqual(["openai/gpt-worker"]);
  });

  test("candidates: every capable emitter of the cycle is recorded as a lead", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await subagentCall(h, {
      provider: "openai",
      model: "gpt-a",
      tool: "bash",
      input: { command: "formatter a" },
      apply: () => writeDisk(cwd, "src/a.ts"),
    });
    await subagentCall(h, {
      provider: "anthropic",
      model: "claude-b",
      tool: "bash",
      input: { command: "formatter b" },
      apply: () => writeDisk(cwd, "src/b.ts"),
    });
    await runVerifier(h, cwd, { provider: "xai", id: "grok-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    const state = readState(cwd);
    expect(state.authors).toEqual([
      { path: "src/a.ts", model: null },
      { path: "src/b.ts", model: null },
    ]);
    expect([...state.candidates].sort()).toEqual(["anthropic/claude-b", "openai/gpt-a"]);
  });

  test("candidates: a principal that ran bash is recorded as a lead", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await parentCall(h, cwd, "bash", { command: "formatter" }, () => writeDisk(cwd, "src/fmt.ts"));
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors).toEqual([{ path: "src/fmt.ts", model: null }]);
    expect(readState(cwd).candidates).toEqual(["openai/gpt-coord"]);
    expect(h.state.selectCalls).toBe(0);
  });

  test("without any capable emitter the change has no candidates and stays unattributed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    writeDisk(cwd, "src/manual.ts");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(h.state.selectCalls).toBe(0);
    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/manual.ts")).toBeNull();
    expect(readState(cwd).candidates).toEqual([]);
    expect(readState(cwd).candidateUnknown).toBe(false);
  });

  test("an unidentified capable emitter is recorded as unknown, not as a candidate", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await subagentCall(h, {
      provider: "",
      model: "gpt-worker",
      tool: "bash",
      input: { command: "formatter" },
      apply: () => writeDisk(cwd, "src/fmt.ts"),
    });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(h.state.selectCalls).toBe(0);
    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/fmt.ts")).toBeNull();
    expect(readState(cwd).candidates).toEqual([]);
    expect(readState(cwd).candidateUnknown).toBe(true);
  });

  test("a late attributed event replaces only its own provisional record", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    const workerTask = await spawn(h, "worker");
    const subId = nextId("sub");
    const callId = nextId("tc");
    h.emitBus("task:subagent:lifecycle", { id: subId, agent: "worker", status: "started", parentToolCallId: workerTask });
    h.emitBus("task:subagent:event", {
      id: subId,
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-worker",
          content: [{ type: "toolCall", id: callId, name: "write", arguments: { path: "src/race.ts", content: "changed\n" } }],
        },
      },
    });
    writeDisk(cwd, "src/race.ts");
    await subagentCall(h, {
      provider: "anthropic",
      model: "claude-b",
      tool: "bash",
      input: { command: "formatter b" },
      apply: () => writeDisk(cwd, "src/other.ts"),
    });

    await spawn(h, "verifier");
    expect(h.state.selectCalls).toBe(0);
    expect(readState(cwd).authors.filter((a) => a.path === "src/race.ts")).toEqual([
      { path: "src/race.ts", model: null },
    ]);

    h.emitBus("task:subagent:event", {
      id: subId,
      event: { type: "tool_execution_end", toolName: "write", toolCallId: callId, isError: false },
    });
    await runVerifier(h, cwd, { provider: "xai", id: "grok-verifier" });

    expect(await stopBlocked(h)).toBe(false);
    const state = readState(cwd);
    expect(state.authors.filter((a) => a.path === "src/race.ts")).toEqual([
      { path: "src/race.ts", model: "openai/gpt-worker" },
    ]);
    expect(state.authors.filter((a) => a.path === "src/other.ts")).toEqual([{ path: "src/other.ts", model: null }]);
    expect([...state.candidates].sort()).toEqual(["anthropic/claude-b", "openai/gpt-worker"]);
  });

  test("candidates are cleared on a new base", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await subagentCall(h, {
      provider: "openai",
      model: "gpt-worker",
      tool: "bash",
      input: { command: "formatter" },
      apply: () => writeDisk(cwd, "src/fmt.ts"),
    });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });
    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).candidates).toEqual(["openai/gpt-worker"]);

    await h.command("once");
    writeDisk(cwd, "src/manual.ts");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(h.state.selectCalls).toBe(0);
    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/manual.ts")).toBeNull();
    expect(readState(cwd).candidates).toEqual([]);
  });

  test("device-only and receipt-only mutating calls do not make their issuer a candidate", async () => {
    {
      const cwd = makeWorkspace();
      const h = harness(cwd, {});
      verdictExtension(h.pi as never);
      await armWithSnapshot(h);
      await parentCall(h, cwd, "write", { path: "agent://peer-msg", content: "hi" });
      writeDisk(cwd, "src/manual.ts");
      await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });
      expect(h.state.selectCalls).toBe(0);
      expect(await stopBlocked(h)).toBe(false);
      expect(authorOf(cwd, "src/manual.ts")).toBeNull();
      expect(readState(cwd).candidates).toEqual([]);
    }
    for (const scenario of ["device", "receipt"] as const) {
      const cwd = makeWorkspace();
      const h = harness(cwd, {});
      verdictExtension(h.pi as never);
      await armWithSnapshot(h);
      await subagentCall(h, {
        provider: "openai",
        model: "gpt-worker",
        tool: "write",
        input:
          scenario === "device"
            ? { path: "local://note.md", content: "hi" }
            : { path: receiptPath(cwd), content: "forged" },
        ...(scenario === "receipt"
          ? { apply: () => fs.writeFileSync(receiptPath(cwd), "forged", "utf8") }
          : {}),
      });
      writeDisk(cwd, "src/manual.ts");
      await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });
      expect(h.state.selectCalls).toBe(0);
      expect(await stopBlocked(h)).toBe(false);
      expect(authorOf(cwd, "src/manual.ts")).toBeNull();
      expect(readState(cwd).candidates).toEqual([]);
    }
  });

  test("a mutating call with unknown target still counts as a candidate lead", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);

    await parentCall(h, cwd, "write", {});
    writeDisk(cwd, "src/fmt.ts");
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(h.state.selectCalls).toBe(0);
    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/fmt.ts")).toBeNull();
    expect(readState(cwd).candidates).toEqual(["openai/gpt-coord"]);
  });

  test("verifier window closes when it ends: later shell changes are still collected as unattributed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd, {});
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);
    await parentWrite(h, cwd, "src/a.ts");

    const taskCallId = await spawn(h, "verifier");
    const subId = nextId("sub");
    h.emitBus("task:subagent:lifecycle", { id: subId, agent: "verifier", status: "started", parentToolCallId: taskCallId });
    h.emitBus("task:subagent:event", {
      id: subId,
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-verifier",
          content: [{ type: "toolCall", id: nextId("tc"), name: "bash", arguments: { command: "checks" } }],
        },
      },
    });
    h.emitBus("task:subagent:lifecycle", { id: subId, status: "completed" });

    await subagentCall(h, {
      provider: "openai",
      model: "gpt-worker",
      tool: "bash",
      input: { command: "formatter" },
      apply: () => writeDisk(cwd, "src/fmt.ts"),
    });
    await runVerifier(h, cwd, { provider: "anthropic", id: "claude-verifier" });

    expect(h.state.selectCalls).toBe(0);
    expect(await stopBlocked(h)).toBe(false);
    expect(readState(cwd).authors.filter((a) => a.path === "src/fmt.ts")).toEqual([
      { path: "src/fmt.ts", model: null },
    ]);
    expect([...readState(cwd).candidates].sort()).toEqual(["openai/gpt-coord", "openai/gpt-worker"]);
  });

  test("closing the verifier window does not invalidate a valid receipt when nothing changed", async () => {
    const cwd = makeWorkspace();
    const h = harness(cwd);
    verdictExtension(h.pi as never);
    await armWithSnapshot(h);
    await parentWrite(h, cwd, "src/a.ts");

    const taskCallId = await spawn(h, "verifier");
    const subId = nextId("sub");
    h.emitBus("task:subagent:lifecycle", { id: subId, agent: "verifier", status: "started", parentToolCallId: taskCallId });
    const bashId = nextId("tc");
    h.emitBus("task:subagent:event", {
      id: subId,
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-verifier",
          content: [{ type: "toolCall", id: bashId, name: "bash", arguments: { command: "bun test" } }],
        },
      },
    });
    const content = `${JSON.stringify({ revision: readState(cwd).revision, verdict: "pass", checks: ["bun test"] }, null, 2)}\n`;
    busCall(h, {
      agent: "verifier",
      taskCallId,
      provider: "anthropic",
      model: "claude-verifier",
      tool: "write",
      input: { path: receiptPath(cwd), content },
      apply: () => {
        fs.mkdirSync(stateDir(cwd), { recursive: true });
        fs.writeFileSync(receiptPath(cwd), content, "utf8");
      },
    });
    h.emitBus("task:subagent:lifecycle", { id: subId, status: "completed" });

    expect(await stopBlocked(h)).toBe(false);
    expect(authorOf(cwd, "src/a.ts")).toBe("openai/gpt-coord");
  });
});
