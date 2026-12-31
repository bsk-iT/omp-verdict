const MUTATING_TOOLS: Record<string, true> = { edit: true, write: true, apply_patch: true };
/**
 * Tools known not to write project files (omp tool docs). Anything outside this list —
 * including `bash`, `eval` and unknown tools — counts as able to alter disk, so its
 * issuer is a candidate author of unattributed changes.
 */
export const READONLY_TOOLS: Record<string, true> = {
  read: true,
  grep: true,
  glob: true,
  find: true,
  web_search: true,
  todo: true,
  ask: true,
  wait: true,
  task: true,
  // Coordinator discovery by exact project name: locates directories, reads no code.
  maestro_locate_project: true,
};
type PendingCall = { tool: string; input: unknown; model: string | null };
type Actor = { agent: string; parent: string | null; calls: Map<string, PendingCall>; providerError: string | null };

/** Tool arguments and bus payloads arrive as untrusted JSON, so every read narrows first. */
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * Observes tracked parent `task` calls on the parent bus and reports each successful
 * subagent mutation with the model that issued it. A write is attributed only when the
 * spawn's lifecycle `started` frame names a tracked `parentToolCallId`, the issuing
 * `message_end` carried the call, and its `tool_execution_end` succeeded. `clear()`
 * drops every binding, so a previous cycle's actors cannot leak into the next one.
 */
export function observeSubagents(
  bus: { on(channel: string, listener: (data: unknown) => void): unknown },
  onWrite: (
    tool: string,
    input: unknown,
    model: string | null,
    verifier: boolean,
    parentCallId: string | null,
    callId: string,
  ) => void,
  onCallStart?: (tool: string, input: unknown, callId: string) => void,
  onFailure?: (parentCallId: string | null, errorMessage: string) => void,
  onCapable?: (tool: string, model: string | null, verifier: boolean, input: unknown) => void,
  onActorEnd?: (agent: string, status: string) => void,
): { track(callId: string): void; clear(): void } {
  const tracked = new Set<string>();
  const actors = new Map<string, Actor>();

  bus.on("task:subagent:lifecycle", (data) => {
    const payload = record(data);
    const id = text(payload?.id);
    if (!payload || !id) return;
    if (payload.status === "started") {
      const parent = text(payload.parentToolCallId);
      // Concurrent spawns from untracked calls stay invisible instead of borrowing this cycle's authorship.
      if (!parent || !tracked.has(parent)) return;
      const agent = text(payload.agent) ?? "";
      actors.set(id, { agent, parent, calls: new Map(), providerError: null });
      return;
    }
    if (payload.status === "completed" || payload.status === "failed" || payload.status === "aborted") {
      const actor = actors.get(id);
      if (!actor) return;
      // End-of-run hooks (e.g. closing the verifier's capable window) run before the
      // provider-failure binding, so that binding sees the post-scan revision.
      onActorEnd?.(actor.agent, payload.status);
      if (payload.status === "failed" && actor.agent === "verifier" && actor.providerError) {
        onFailure?.(actor.parent, actor.providerError);
      }
      actors.delete(id);
    }
  });

  bus.on("task:subagent:event", (data) => {
    const payload = record(data);
    const id = text(payload?.id);
    const event = record(payload?.event);
    if (!id || !event) return;
    const actor = actors.get(id);
    if (!actor) return;

    if (event.type === "message_end") {
      const message = record(event.message);
      if (message?.role !== "assistant") return;
      if (message.stopReason === "error") {
        const error = text(message.errorMessage);
        if (error) actor.providerError = error;
      } else {
        // A later clean assistant turn supersedes an earlier recovered provider error.
        actor.providerError = null;
      }
      const provider = text(message.provider);
      const modelId = text(message.model);
      // The model on the message that issued the call is the effective one, even after a mid-run switch.
      const model = provider && modelId ? `${provider}/${modelId}` : null;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const call = record(block);
        if (!call || call.type !== "toolCall") continue;
        const tool = text(call.name);
        const callId = text(call.id);
        if (!tool || !callId) continue;
        if (READONLY_TOOLS[tool] !== true) onCapable?.(tool, model, actor.agent === "verifier", call.arguments);
        if (MUTATING_TOOLS[tool] !== true) continue;
        actor.calls.set(callId, { tool, input: call.arguments, model });
        onCallStart?.(tool, call.arguments, callId);
      }
      return;
    }

    if (event.type === "auto_retry_end" && event.success === false) {
      const error = text(event.finalError);
      if (error) actor.providerError = error;
      return;
    }
    if (event.type === "auto_retry_end" && event.success === true) {
      actor.providerError = null;
      return;
    }

    if (event.type !== "tool_execution_end") return;
    const tool = text(event.toolName);
    const callId = text(event.toolCallId);
    if (!tool || !callId) return;
    const pending = actor.calls.get(callId);
    // Consume even on error or mismatch, so a reused call id never inherits stale authorship.
    actor.calls.delete(callId);
    if (!pending || pending.tool !== tool || event.isError === true) return;
    onWrite(tool, pending.input, pending.model, actor.agent === "verifier", actor.parent, callId);
  });

  return {
    track: (callId) => {
      if (callId) tracked.add(callId);
    },
    clear: () => {
      tracked.clear();
      actors.clear();
    },
  };
}
