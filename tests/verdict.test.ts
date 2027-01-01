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
  isTransientArtifact,
  mentionsVerifier,
  modelFamilies,
  relativeTo,
  sameFamily,
  scanTree,
  sessionDir,
  stampChanged,
  type ModelFacade,
  type Mutation,
  type StampScan,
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

  test("reads apply_patch sections, including the move destination", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/new.ts",
      "+line",
      "*** Update File: src/a.ts",
      "*** Move to: src/renamed.ts",
      "*** Delete File: src/old.ts",
      "*** End Patch",
    ].join("\n");
    expect(extractMutationPaths("apply_patch", { input: patch })).toEqual([
      "src/new.ts",
      "src/a.ts",
      "src/renamed.ts",
      "src/old.ts",
    ]);
  });

  test("unquotes a quoted apply_patch move destination with spaces", () => {
    const patch = '*** Update File: src/a.ts\n*** Move to: "src/my file.ts"\n';
    expect(extractMutationPaths("apply_patch", { input: patch })).toEqual(["src/a.ts", "src/my file.ts"]);
  });

  test("reads magic sections and ignores hash lines inside fences", () => {
    const patch = "# src/jobs.ts\n- declare limit\n```\n# not/a/path.ts\n```\n# src/parse.ts\n- rename it\n";
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["src/jobs.ts", "src/parse.ts"]);
  });

  test("reads the hashline move destination after its section path", () => {
    const patch = "[src/a.ts#1A2B]\nPUT 1.=1:\n+x\nMV lib/welcome.py\n";
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["src/a.ts", "lib/welcome.py"]);
  });

  test("reads patch-mode rename destinations beside the top-level path", () => {
    expect(
      extractMutationPaths("edit", {
        path: "src/a.ts",
        edits: [{ op: "update", rename: "src/b.ts" }, { op: "update" }],
      }),
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("reads the current sloppy section format, one header per file", () => {
    const patch = "@@:open jobs.ts\n@@:find\nx\n@@:rep\ny\n@@:open src/parse.ts\n@@:find\na\n@@:repn\nb\n";
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["jobs.ts", "src/parse.ts"]);
  });

  test("sloppy body text never becomes a path, whatever it looks like", () => {
    // Sloppy find/rep bodies are raw source text: only the @@:open headers name files.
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
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["README.md"]);
  });

  test("an escaped sloppy header inside the body is literal text", () => {
    const patch = "@@:open README.md\n@@:find\nx\n@@:rep\n\\@@:open fantasma.ts\n";
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["README.md"]);
  });

  test("reads hashline sections wrapped in the patch envelope", () => {
    const patch = "*** Begin Patch\n[src/a.ts#1A2B]\nPUT >$:\n+x\n[src/b.ts#00FF]\nPUT >$:\n+y\n*** End Patch\n";
    expect(extractMutationPaths("edit", { input: patch })).toEqual(["src/a.ts", "src/b.ts"]);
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
    expect(applyFamilyVeto(verified, modelFamilies(facade(null, "anthropic"))).code).toBe("unknown-family");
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

  test("rejects checks that are not non-empty strings", () => {
    expect(checkReceipt({ ...good, checks: [123] }, gate).code).toBe("no-checks");
    expect(checkReceipt({ ...good, checks: [null] }, gate).code).toBe("no-checks");
    expect(checkReceipt({ ...good, checks: ["  "] }, gate).code).toBe("no-checks");
    expect(checkReceipt({ ...good, checks: ["bun test", ""] }, gate).code).toBe("no-checks");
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
  const scan = (entries: Record<string, number>): StampScan =>
    new Map(Object.entries(entries).map(([file, mtime]) => [file, { mtime, size: 1, ctime: 1, name: file }]));

  test("reports added, modified, and deleted files", () => {
    const before = scan({ "src/a.ts": 1, "src/b.ts": 1, "src/gone.ts": 1 });
    const after = scan({ "src/a.ts": 1, "src/b.ts": 2, "src/new.ts": 1 });
    expect(escapedPaths(before, after)).toEqual(["src/b.ts", "src/gone.ts", "src/new.ts"]);
  });

  test("a case-only rename is a change and is reported once (win32)", () => {
    if (process.platform !== "win32") return;
    const before: StampScan = new Map([["src/a.ts", { mtime: 1, size: 5, ctime: 1, name: "src/a.ts" }]]);
    const after: StampScan = new Map([["src/a.ts", { mtime: 1, size: 5, ctime: 2, name: "src/A.ts" }]]);
    expect(stampChanged(before, after)).toBe(true);
    expect(escapedPaths(before, after)).toEqual(["src/A.ts"]);
  });

  test("never reports the gate's own artifacts", () => {
    // The state file is rewritten on every mutation; without this it would block every cycle.
    const before = scan({});
    const after = scan({ ".omp/verdict/current.json": 1, ".omp/verdict/receipt.json": 1 });
    expect(escapedPaths(before, after)).toEqual([]);
  });

  test("escapedPaths reports the raw diff; transient filtering is the scan call site's job", () => {
    const before = scan({ "src/a.ts": 1 });
    const after = scan({
      "src/a.ts": 2,
      "run.log": 1,
      "logs/build.log.2": 1,
      "test-results/out.txt": 1,
      "test-results/config.ts": 1,
      "playwright-report/index.html": 1,
      "tests/fixtures/sample.log": 1,
      "src/__snapshots__/a.snap": 1,
    });
    expect(escapedPaths(before, after)).toEqual([
      "logs/build.log.2",
      "playwright-report/index.html",
      "run.log",
      "src/__snapshots__/a.snap",
      "src/a.ts",
      "test-results/config.ts",
      "test-results/out.txt",
      "tests/fixtures/sample.log",
    ]);
    // Stamp comparison is where transient churn is ignored — unless the path is kept
    // (explicitly written/approved), in which case its drift counts again. A bare
    // root-level `.log` has no artifact signal and is never ignored.
    expect(stampChanged(scan({ "logs/run.log": 1 }), scan({ "logs/run.log": 2 }))).toBe(false);
    expect(stampChanged(scan({ "logs/run.log": 1 }), scan({ "logs/run.log": 2 }), new Set(["logs/run.log"]))).toBe(true);
    expect(stampChanged(scan({ "run.log": 1 }), scan({ "run.log": 2 }))).toBe(true);
    expect(stampChanged(scan({ "test-results/config.ts": 1 }), scan({ "test-results/config.ts": 2 }))).toBe(true);
  });

  test("excludePaths drops proven ignored churn and deletions, unless the path is kept", () => {
    const before = scan({ "bin/out.dll": 1, "src/a.ts": 1 });
    // Present churn and a clean deletion of excluded paths never count...
    expect(stampChanged(before, scan({ "src/a.ts": 1 }), undefined, new Set(["bin/out.dll"]))).toBe(false);
    expect(
      stampChanged(
        scan({ "bin/out.dll": 1 }),
        scan({ "bin/out.dll": 2 }),
        undefined,
        new Set(["bin/out.dll"]),
      ),
    ).toBe(false);
    // ...but a kept (explicit/approved) path always counts, deleted or present.
    expect(stampChanged(before, scan({ "src/a.ts": 1 }), new Set(["bin/out.dll"]), new Set(["bin/out.dll"]))).toBe(true);
    expect(
      stampChanged(
        scan({ "bin/out.dll": 1 }),
        scan({ "bin/out.dll": 2 }),
        new Set(["bin/out.dll"]),
        new Set(["bin/out.dll"]),
      ),
    ).toBe(true);
    // Without the exclusion proof the same deletion counts.
    expect(stampChanged(before, scan({ "src/a.ts": 1 }))).toBe(true);
  });
});

describe("isTransientArtifact", () => {
  test("names log and report churn, never sources, fixtures or snapshots", () => {
    expect(isTransientArtifact("run.log")).toBe(false);
    expect(isTransientArtifact("debug.log")).toBe(false);
    expect(isTransientArtifact("logs/run.log")).toBe(true);
    expect(isTransientArtifact("logs/app.log.12")).toBe(true);
    expect(isTransientArtifact("app.log.3")).toBe(true);
    expect(isTransientArtifact("test-results/run.json")).toBe(true);
    expect(isTransientArtifact("src/a.ts")).toBe(false);
    expect(isTransientArtifact("src/catalog.ts")).toBe(false);
    expect(isTransientArtifact("test-results/config.ts")).toBe(false);
    expect(isTransientArtifact("playwright-report/index.html")).toBe(true);
    expect(isTransientArtifact("tests/fixtures/run.log")).toBe(false);
    expect(isTransientArtifact("src/__snapshots__/run.log")).toBe(false);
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

    expect([...scanTree(root).keys()].sort()).toEqual(
      process.platform === "win32" ? ["readme.md", "src/a.ts"] : ["README.md", "src/a.ts"],
    );
  });

  test("stamps catch a same-size swap with preserved mtime as an escaped change", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-stamps-"));
    const target = path.join(root, "a.ts");
    fs.writeFileSync(target, "changed\n", "utf8");
    const fixed = new Date(1700000000000);
    fs.utimesSync(target, fixed, fixed);
    const stampsBefore = scanTree(root);

    const approvedCtime = stampsBefore.get("a.ts")?.ctime;
    // ctimeMs tick is coarse and ctime cannot be set via utimes, so swap until it moves.
    for (let attempt = 0; attempt < 1000 && fs.statSync(target).ctimeMs === approvedCtime; attempt++) {
      fs.writeFileSync(target, "CHANGED\n", "utf8");
      fs.utimesSync(target, fixed, fixed);
    }

    expect(scanTree(root).get("a.ts")?.mtime).toBe(stampsBefore.get("a.ts")?.mtime);
    expect(escapedPaths(stampsBefore, scanTree(root))).toEqual(["a.ts"]);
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
