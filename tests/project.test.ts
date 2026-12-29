import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectRoots } from "../extensions/lib/project";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-roots-"));
/** First space-chunk of `spaced`: exists so a truncating scan would wrongly return it. */
const ancestor = path.join(root, "my");
const spaced = path.join(root, "my project");
const spacedChild = path.join(spaced, "sub folder");
const plain = path.join(root, "plain");
const plainChild = path.join(plain, "child");

fs.mkdirSync(ancestor, { recursive: true });
fs.mkdirSync(spacedChild, { recursive: true });
fs.mkdirSync(plainChild, { recursive: true });
fs.writeFileSync(path.join(spaced, "notes.txt"), "notes");
fs.writeFileSync(path.join(root, "plain.txt"), "plain");

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const slash = (p: string): string => p.replace(/\\/g, "/");
const resolved = (p: string): string => path.resolve(p);

describe("projectRoots", () => {
  test("finds an unquoted absolute directory in a sentence", () => {
    expect(projectRoots(`trabalhe em ${plain} hoje`)).toEqual([resolved(plain)]);
    expect(projectRoots(`${plain} corrija o bug`)).toEqual([resolved(plain)]);
  });

  test("strips surrounding punctuation and keeps mention order", () => {
    expect(projectRoots(`(${plain}).`)).toEqual([resolved(plain)]);
    expect(projectRoots(`${plain}, depois ${plainChild};`)).toEqual([resolved(plain), resolved(plainChild)]);
  });

  test("finds a spaced directory between quotes or backticks, not its first chunk", () => {
    expect(projectRoots(`"${spaced}" revise`)).toEqual([resolved(spaced)]);
    expect(projectRoots(`'${slash(spaced)}' revise`)).toEqual([resolved(spaced)]);
    expect(projectRoots("`" + spaced + "` revise")).toEqual([resolved(spaced)]);
  });

  test("finds a spaced directory that fills the whole prompt or a whole line", () => {
    expect(projectRoots(spaced)).toEqual([resolved(spaced)]);
    expect(projectRoots(`use a pasta:\n${spaced}\npara corrigir`)).toEqual([resolved(spaced)]);
  });

  test("finds a spaced directory in the middle of a sentence", () => {
    expect(projectRoots(`trabalhe em ${spacedChild} hoje`)).toEqual([resolved(spacedChild)]);
  });

  test("accepts Windows paths with forward and mixed separators", () => {
    expect(projectRoots(`"${slash(spaced)}"`)).toEqual([resolved(spaced)]);
    if (process.platform !== "win32") return;
    const mixed = spaced.replace("\\", "/");
    expect(projectRoots(`trabalhe em ${mixed} hoje`)).toEqual([resolved(spaced)]);
  });

  test("does not return an ancestor for a missing or file path", () => {
    expect(projectRoots(`"${path.join(spaced, "missing")}"`)).toEqual([]);
    expect(projectRoots(`"${path.join(spaced, "notes.txt")}"`)).toEqual([]);
    expect(projectRoots(`abra ${path.join(root, "plain.txt")} agora`)).toEqual([]);
    expect(projectRoots(`abra ${path.join(root, "missing")} agora`)).toEqual([]);
  });

  test("does not truncate an unquoted spaced path to an ancestor", () => {
    expect(projectRoots(`trabalhe em ${path.join(spaced, "missing")} hoje`)).toEqual([]);
    expect(projectRoots(`leia ${path.join(spaced, "notes.txt")} hoje`)).toEqual([]);
  });

  test("ignores URLs even when the URL path ends with an existing directory", () => {
    const urlPath = slash(plain).replace(/^[A-Za-z]:/, "");
    expect(projectRoots(`veja https://example.com${urlPath} e file://${slash(plain)}`)).toEqual([]);
  });

  test("deduplicates slash, trailing-slash and (on Windows) case variants", () => {
    const slashPlain = slash(plain);
    const prompt =
      process.platform === "win32" ? `${slashPlain}/ ${plain} ${slashPlain.toUpperCase()}` : `${slashPlain}/ ${plain}`;
    expect(projectRoots(prompt)).toEqual([resolved(plain)]);
  });

  test("ignores relative paths, the bare command, a lone root and UNC misses", () => {
    expect(projectRoots("")).toEqual([]);
    expect(projectRoots("edite src/app.ts em ./aqui ou ../la")).toEqual([]);
    expect(projectRoots("escolha on / off")).toEqual([]);
    expect(projectRoots("/verdict on")).toEqual([]);
    expect(projectRoots("\\\\servidor\\share\\projeto")).toEqual([]);
  });
});
