import fs from "node:fs";
import path from "node:path";

// Never probe network shares or URLs just because a user pasted them into chat.
const localPath = process.platform === "win32" ? /^[a-z]:[\\/](?![\\/])/i : /^\/(?!\/)/;
const token = /(["'`])([^\r\n]*?)\1|[^\s"'`]+/g;

export function projectRoots(prompt: string): string[] {
  const roots = new Map<string, string>();
  for (const line of prompt.split(/\r?\n/)) {
    const words = [...line.matchAll(token)];
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const quoted = word[2] !== undefined;
      const start = quoted ? word[2] : word[0].replace(/^[([{<]+/, "");
      if (!localPath.test(start)) continue;

      // Quotes delimit an exact path. In prose, prefer the longest existing name,
      // but never fall back to a parent when a later word continues the path.
      let candidate = start;
      let directory: string | undefined;
      for (let j = i; j < words.length; j++) {
        if (j > i) {
          const next = words[j];
          if (next[1] || localPath.test(next[0]) || next[0].includes("://")) break;
          if (/[\\/]/.test(next[0])) directory = undefined;
          candidate += ` ${next[0]}`;
        }
        const value = quoted ? candidate : candidate.replace(/[.,;:!?)\]}>]+$/, "");
        if (value !== path.parse(value).root) {
          const stat = fs.statSync(value, { throwIfNoEntry: false });
          if (stat) directory = stat.isDirectory() ? path.resolve(value) : undefined;
        }
        if (quoted || value !== candidate || j - i >= 10) break;
      }
      if (!directory || directory === path.parse(directory).root) continue;
      const key = process.platform === "win32" ? directory.toLowerCase() : directory;
      if (!roots.has(key)) roots.set(key, directory);
    }
  }
  return [...roots.values()];
}
