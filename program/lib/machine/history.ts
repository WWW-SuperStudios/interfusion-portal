/**
 * What a command is filed under (normalised command + repo + package), and what its own runs say of
 * its size.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Fewer runs than this say little about a command. */
export const FEW = 5;

export function pct(values: ReadonlyArray<number>, q: number): number {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.max(0, Math.round((q / 100) * v.length + 0.5) - 1))]!;
}

const roots = new Map<string, { repo: string | null; pkg: string | null }>();

function locate(cwd: string) {
  const hit = roots.get(cwd);
  if (hit) return hit;
  let pkg: string | null = null;
  let repo: string | null = null;
  for (let dir = NodePath.resolve(cwd); ; dir = NodePath.dirname(dir)) {
    if (pkg === null && NodeFS.existsSync(NodePath.join(dir, "package.json"))) pkg = dir;
    if (NodeFS.existsSync(NodePath.join(dir, ".git"))) {
      repo = dir;
      break;
    }
    if (NodePath.dirname(dir) === dir) break;
  }
  const found = { repo, pkg };
  roots.set(cwd, found);
  return found;
}

/** A worktree's main checkout (its `.git` file names `<main>/.git/worktrees/<name>`), else itself. */
function mainRepo(repo: string): string {
  const dotGit = NodePath.join(repo, ".git");
  if (!NodeFS.statSync(dotGit).isFile()) return repo;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(NodeFS.readFileSync(dotGit, "utf8"));
  const cut = m
    ? m[1]!.lastIndexOf(`${NodePath.sep}.git${NodePath.sep}worktrees${NodePath.sep}`)
    : -1;
  return cut > 0 ? m![1]!.slice(0, cut) : repo;
}

export const SCRIPT_RUNNER = /^(?:.*\/)?(?:node|tsx|bun|deno|python[\d.]*|ruby|bash|zsh|sh)$/;
const NEXT_COMMAND = /^(?:&&|\|\|?|&)$|;$/;
const FILE_WORD = /^[^\s:=<>|&;"'`$-][^\s:=<>|&;"'`$]*\.[A-Za-z]\w*$/;

/**
 * A command without the files it was handed, so `lint a.ts` and `lint b.ts c.ts` share a history.
 * Their number stays, to the next power of two, and so do scripts: `node x.mjs` and `./x.sh` are the command.
 * `program`: the text begins with a program, not with what one was handed.
 */
export function commandKey(text: string, program = true): string {
  const out: string[] = [];
  let starts = program;
  let script = false;
  let files = 0;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (SCRIPT_RUNNER.test(word)) script = true;
    else if (FILE_WORD.test(word) && word.includes("/")) {
      if (!script && !starts) {
        if (files > 0) out.pop();
        out.push(`<files:${2 ** Math.ceil(Math.log2(++files))}>`);
        continue;
      }
      script = false;
    }
    // Settings before a program (`A=1 ./x.sh`) leave its place open.
    starts = NEXT_COMMAND.test(word) || (starts && /^\w+=/.test(word));
    files = 0;
    out.push(word);
  }
  return out.join(" ");
}

/** The repository a folder is in, by the name its commands are filed under, or null. */
export function repoNameOf(cwd: string): string | null {
  const { repo } = locate(cwd);
  return repo === null ? null : NodePath.basename(mainRepo(repo));
}

/**
 * A command's signature: `<repo name>:<package path in the repo>:<command>`, with the repo's own
 * path written as `<repo>`, so the same step in two checkouts of one repo shares its history.
 */
export function signatureOf(text: string, cwd: string): string {
  const { repo, pkg } = locate(cwd);
  const command = commandKey(text);
  if (repo === null) return `-:${cwd}:${command}`;
  const name = repoNameOf(cwd);
  const rel = pkg !== null && pkg.startsWith(repo) ? NodePath.relative(repo, pkg) || "." : ".";
  return `${name}:${rel}:${command.split(repo).join("<repo>")}`;
}
