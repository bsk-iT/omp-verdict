import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFamilyVeto,
  checkReceipt,
  computeRevision,
  escapedPaths,
  extractMutationPaths,
  isDeviceTarget,
  isReceiptPath,
  mentionsVerifier,
  modelFamilies,
  relativeTo,
  sameFamily,
  scanTree,
  sessionDir,
  type ModelFacade,
  type Mutation,
} from "../extensions/verdict";

const mutation = (seq: number, path: string): Mutation => ({ seq, tool: "edit", path });

/** Stub facade: `current`/`resolve` return the family token directly. */
const facade = (author: string | null, verifier: string | null): ModelFacade => ({
  current: () => author,
  resolve: () => verifier,
  family: (model) => String(model),
});

describe("computeRevision", () => {
  test("is stable for the same change set", () => {
    const set = [mutation(1, "src/a.ts"), mutation(2, "src/b.ts")];
    expect(computeRevision(set)).toBe(computeRevision([...set]));
  });

  test("changes when a further edit lands", () => {
    const before = computeRevision([mutation(1, "src/a.ts")]);
    const after = computeRevision([mutation(1, "src/a.ts"), mutation(2, "src/a.ts")]);
    expect(after).not.toBe(before);
  });

  test("changes when the same edit targets a different file", () => {
    expect(computeRevision([mutation(1, "src/a.ts")])).not.toBe(computeRevision([mutation(1, "src/b.ts")]));
  });

  test("empty change set is the clean revision", () => {
    expect(computeRevision([])).toHaveLength(16);
  });
});

describe("extractMutationPaths", () => {
  test("reads hashline section headers from an edit patch", () => {
    const patch = "[src/a.ts#1A2B]\nPUT >$:\n+line\n\n[src/b.ts#00FF]\nREM\n";
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("falls back to a path argument when the patch carries no header", () => {
    expect(extractMutationPaths("edit", { path: "src/a.ts" })).toEqual(["src/a.ts"]);
  });

  test("reads the write target", () => {
    expect(extractMutationPaths("write", { path: ".omp/verdict/receipt.json" })).toEqual([
      ".omp/verdict/receipt.json",
    ]);
  });

  test("marks an unreadable payload instead of guessing", () => {
    expect(extractMutationPaths("write", {})).toEqual(["<unknown>"]);
  });

  test("drops a device target instead of counting it as a change", () => {
    // Regression: `write xd://retain` entered the change set, so the gate demanded verification
    // of something no check could ever cover.
    expect(extractMutationPaths("write", { path: "xd://retain", content: "{}" })).toEqual([]);
    expect(extractMutationPaths("write", { path: "memory://12", content: "{}" })).toEqual([]);
  });
});

describe("isReceiptPath", () => {
  test("matches the receipt on every separator style", () => {
    expect(isReceiptPath(".omp/verdict/receipt.json")).toBe(true);
    expect(isReceiptPath(".omp\\verdict\\receipt.json")).toBe(true);
    expect(isReceiptPath("C:/repo/.omp/verdict/receipt.json")).toBe(true);
  });

  test("leaves ordinary workspace files alone", () => {
    expect(isReceiptPath("src/verdict.ts")).toBe(false);
    expect(isReceiptPath(".omp/config.yml")).toBe(false);
  });
});

describe("isDeviceTarget", () => {
  test("flags device schemes and one-colon device prefixes", () => {
    expect(isDeviceTarget("xd://retain")).toBe(true);
    expect(isDeviceTarget("memory://12")).toBe(true);
    expect(isDeviceTarget("skill://caveman")).toBe(true);
    expect(isDeviceTarget("xd:retain")).toBe(true);
  });

  test("keeps filesystem paths, including Windows drives", () => {
    expect(isDeviceTarget("src/a.ts")).toBe(false);
    expect(isDeviceTarget("C:\\repo\\a.ts")).toBe(false);
    expect(isDeviceTarget("C:/repo/a.ts")).toBe(false);
    expect(isDeviceTarget("/repo/a.ts")).toBe(false);
  });
});

describe("sessionDir", () => {
  test("is distinct per session and lives under the protected prefix", () => {
    const first = sessionDir("/work/proj", "session-a");
    const second = sessionDir("/work/proj", "session-b");
    expect(first).not.toBe(second);
    expect(first.startsWith(path.join("/work/proj", ".omp", "verdict", "sessions"))).toBe(true);
  });
});

describe("mentionsVerifier", () => {
  test("finds the verifier in a batch spawn", () => {
    expect(mentionsVerifier({ tasks: [{ agent: "scout" }, { agent: "verifier" }] })).toBe(true);
  });

  test("finds the verifier in a flat spawn", () => {
    expect(mentionsVerifier({ agent: "verifier" })).toBe(true);
  });

  test("ignores spawns of other agents", () => {
    expect(mentionsVerifier({ tasks: [{ agent: "scout" }] })).toBe(false);
    expect(mentionsVerifier({})).toBe(false);
  });
});

describe("modelFamilies", () => {
  test("reads both lineages", () => {
    expect(modelFamilies(facade("openai", "anthropic"))).toEqual({ author: "openai", verifier: "anthropic" });
  });

  test("reports an unresolvable verifier instead of inventing one", () => {
    expect(modelFamilies(facade("openai", null)).verifier).toBeNull();
  });

  test("survives a facade that throws", () => {
    const broken: ModelFacade = {
      current: () => {
        throw new Error("no session");
      },
      resolve: () => {
        throw new Error("no session");
      },
      family: (model) => String(model),
    };
    expect(modelFamilies(broken)).toEqual({ author: null, verifier: null });
  });
});

describe("applyFamilyVeto", () => {
  const verified = { ok: true, code: "verified", detail: "abc123" } as const;

  test("rejects a passing receipt when both sides are the same family", () => {
    // Regression: a /model switch mid-session must not silently keep the gate green.
    const gate = applyFamilyVeto(verified, modelFamilies(facade("openai", "openai")));
    expect(gate.ok).toBe(false);
    expect(gate.code).toBe("same-family");
  });

  test("accepts a passing receipt across families", () => {
    expect(applyFamilyVeto(verified, modelFamilies(facade("openai", "anthropic")))).toEqual(verified);
  });

  test("keeps the original failure when the receipt is already bad", () => {
    const failed = { ok: false, code: "missing-receipt", detail: "not found" } as const;
    expect(applyFamilyVeto(failed, modelFamilies(facade("openai", "openai")))).toEqual(failed);
  });

  test("does not claim independence when a lineage is unknown", () => {
    expect(sameFamily(modelFamilies(facade(null, "anthropic")))).toBe(false);
    expect(applyFamilyVeto(verified, modelFamilies(facade(null, "anthropic")))).toEqual(verified);
  });
});

describe("checkReceipt", () => {
  const gate = { revision: "abc123", lastMutationAt: 1_000, lastVerifierAt: 2_000, receiptMtime: 2_500 };
  const good = { revision: "abc123", verdict: "pass", checks: ["bun test: 8 pass"] };

  test("accepts a fresh passing receipt", () => {
    expect(checkReceipt(good, gate)).toEqual({ ok: true, code: "verified", detail: "abc123" });
  });

  test("accepts a receipt that carries no timestamp field", () => {
    // Regression: a model-invented `at` field once failed the gate for the wrong reason.
    expect(checkReceipt(good, gate).ok).toBe(true);
  });

  test("rejects a missing receipt", () => {
    expect(checkReceipt(null, gate).code).toBe("missing-receipt");
  });

  test("rejects a receipt for another revision", () => {
    expect(checkReceipt({ ...good, revision: "deadbeef" }, gate).code).toBe("stale-receipt");
  });

  test("rejects the placeholder a careless verifier copies", () => {
    // The protocol used to hand out "<clean>" before the first edit; a receipt echoing it is stale.
    expect(checkReceipt({ ...good, revision: "clean" }, gate).code).toBe("stale-receipt");
  });

  test("rejects a failing verdict", () => {
    expect(checkReceipt({ ...good, verdict: "fail" }, gate).code).toBe("verdict-not-pass");
  });

  test("rejects a pass that names no check", () => {
    // A pass with nothing behind it is the false confidence the gate exists to prevent.
    expect(checkReceipt({ ...good, checks: [] }, gate).code).toBe("no-checks");
    expect(checkReceipt({ revision: "abc123", verdict: "pass" }, gate).code).toBe("no-checks");
  });

  test("rejects a receipt file older than the last change", () => {
    expect(checkReceipt(good, { ...gate, receiptMtime: 500 }).code).toBe("receipt-predates-change");
  });

  test("treats a missing receipt file as too old", () => {
    expect(checkReceipt(good, { ...gate, receiptMtime: 0 }).code).toBe("receipt-predates-change");
  });

  test("rejects when no verifier ran after the last change", () => {
    expect(checkReceipt(good, { ...gate, lastVerifierAt: 900 }).code).toBe("verifier-before-change");
  });

  test("rejects a receipt that omits the revision", () => {
    expect(checkReceipt({ verdict: "pass" }, gate).code).toBe("stale-receipt");
  });

  test("ignores the additive audit fields", () => {
    // C3: `verifier` and the per-check seconds are for the audit trail — the gate reads past them.
    const audited = {
      ...good,
      checks: ["bun test: 57 pass (0.2s)"],
      verifier: { model: "openai-codex/gpt-5.6-sol", effort: "xhigh" },
    };
    expect(checkReceipt(audited, gate)).toEqual({ ok: true, code: "verified", detail: "abc123" });
  });
});

describe("escapedPaths", () => {
  const scan = (entries: Record<string, number>): Map<string, number> => new Map(Object.entries(entries));

  test("reports added, modified, and deleted files", () => {
    const before = scan({ "src/a.ts": 1, "src/b.ts": 1, "src/gone.ts": 1 });
    const after = scan({ "src/a.ts": 1, "src/b.ts": 2, "src/new.ts": 1 });
    expect(escapedPaths(before, after, new Set())).toEqual(["src/b.ts", "src/gone.ts", "src/new.ts"]);
  });

  test("excludes what a mutating tool already declared", () => {
    const before = scan({ "src/a.ts": 1 });
    const after = scan({ "src/a.ts": 2 });
    expect(escapedPaths(before, after, new Set(["src/a.ts"]))).toEqual([]);
  });

  test("never reports the gate's own artifacts", () => {
    // The state file is rewritten on every mutation; without this it would block every cycle.
    const before = scan({});
    const after = scan({ ".omp/verdict/current.json": 1, ".omp/verdict/receipt.json": 1 });
    expect(escapedPaths(before, after, new Set())).toEqual([]);
  });
});

describe("scanTree", () => {
  test("walks sources, skips generated directories, and does not follow links", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-scan-"));
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "a");
    fs.writeFileSync(path.join(root, "node_modules", "dep", "index.js"), "b");
    fs.writeFileSync(path.join(root, "README.md"), "c");
    try {
      fs.symlinkSync(root, path.join(root, "loop"));
    } catch {
      // Symlink creation can require elevation on Windows; the walk is written to not need it.
    }

    expect([...scanTree(root).keys()].sort()).toEqual(["README.md", "src/a.ts"]);
  });
});

describe("relativeTo", () => {
  test("normalises a tool-supplied path to the session's own form", () => {
    // Declared paths and walked paths are compared as strings, so both sides must agree.
    expect(relativeTo("/work/proj", "/work/proj/src/a.ts")).toBe("src/a.ts");
    expect(relativeTo("/work/proj", "src\\a.ts")).toBe("src/a.ts");
    expect(relativeTo("C:\\work\\proj", "C:\\work\\proj\\src\\a.ts")).toBe("src/a.ts");
  });
});
