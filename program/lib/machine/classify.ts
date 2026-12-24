/**
 * What an agent may not run at all, by the program each part of a line starts. A small reader, not
 * a shell parser.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DoorConfig } from "./config.ts";

const HEREDOC_RE = /<<-?\s*(['"]?)(\w+)\1/;
const SHELL_HEREDOC_RE = /(?:^|[\s;&|(])(?:\S*\/)?(?:ba|z|da|k)?sh(?:\s+-\w+)*\s*<</;

/** Heredoc bodies are data, not commands (unless fed to a shell): keep the opening line only. */
export function dropHeredocs(text: string): string {
  const out: string[] = [];
  let end: string | null = null;
  for (const line of text.split("\n")) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    const m = HEREDOC_RE.exec(line);
    if (m && !SHELL_HEREDOC_RE.test(line)) end = m[2] ?? null;
  }
  return out.join("\n");
}

/** Split at && || ; | & ( ) { } ` and newlines outside quotes. */
export function segments(raw: string): string[] {
  const text = dropHeredocs(raw);
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        cur += text.slice(i, i + 2);
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === "\\" && i + 1 < text.length) {
      cur += text.slice(i, i + 2);
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (
      ";|&\n(){}`".includes(ch) &&
      !(ch === "&" && ((cur.length > 0 && "<>".includes(cur.at(-1)!)) || text[i + 1] === ">"))
    ) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s !== "");
}

/** What stands before a program and changes nothing about which one it is. */
const WRAPPERS =
  /^(?:\w+=\S*\s+|env\s+|time\s+|nice(?:\s+-n\s*\d+)?\s+|nohup\s+|exec\s+|command\s+|taskpolicy\s+-b\s+|g?timeout\s+\d+\w?\s+)+/;
/** Looks at files or prints words, whatever the words are. */
const READS =
  /^(?:\S*\/)?(?:ps|ls|cat|head|tail|grep|egrep|rg|find|wc|echo|printf|which|type|test|\[|stat|file|jq|sort|uniq|cut|tr|diff|sed\s+-n|git\s+(?:-C\s+\S+\s+)*(?:log|diff|show|grep|blame))(?:\s|$)/;

/** The command as it was typed: `sh -c TEXT` reads as TEXT. */
export const typed = (cmd: ReadonlyArray<string>): string =>
  cmd.length === 3 &&
  cmd[1] === "-c" &&
  ["sh", "bash", "zsh", "dash"].includes(NodePath.basename(cmd[0]!))
    ? cmd[2]!
    : cmd.join(" ");

/** The command as one line, for history. */
export const normCmd = (cmd: ReadonlyArray<string>): string =>
  typed(cmd).split(/\s+/).filter(Boolean).join(" ");

export const RUNNER_RE = /^(?:\S*\/)?(node|bun|deno|tsx|python[\d.]*)(?=\s|$)([\s\S]*)$/;

export function heredocs(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let end: string | null = null;
  let body: string[] = [];
  let opener = "";
  for (const line of text.split("\n")) {
    if (end !== null) {
      if (line.trim() === end) {
        out.push([opener, body.join("\n")]);
        end = null;
        body = [];
      } else body.push(line);
      continue;
    }
    const m = HEREDOC_RE.exec(line);
    if (m) {
      opener = line;
      end = m[2] ?? null;
    }
  }
  if (end !== null) out.push([opener, body.join("\n")]);
  return out;
}

/** Shell-style word split (quotes kept together); null when the quotes do not close. */
export function shellWords(text: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1]!))
        cur += text[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (ch === "\\" && i + 1 < text.length) {
      cur += text[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur !== "") out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (has || cur !== "") out.push(cur);
  return out;
}

const SLEEP_RE =
  /^(?:(?:do|then|else|while|until|if|!)\s+)*(?:\S*\/)?sleep\s+(\d*\.?\d+)([smhd]?)(?=\s|$)/;
const SLEEP_UNITS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

/**
 * Why a command that sleeps too long is refused, or null. A short sleep in a loop that looks for a
 * signal is fine; a long one guesses how long something takes. Quoted text and heredocs are not read.
 */
export function guessedWait(cfg: DoorConfig, text: string): string | null {
  const max = cfg.max_sleep_s;
  if (max === null) return null;
  const longest = Math.max(
    0,
    ...segments(text).map((seg) => {
      const m = SLEEP_RE.exec(seg.replace(WRAPPERS, "").trim());
      return m ? Number(m[1]) * SLEEP_UNITS[m[2] ?? ""]! : 0;
    }),
  );
  if (longest <= max) return null;
  return (
    `sleep ${longest} guesses how long something takes (at most ${max} s, as the step of a loop that looks for a signal). ` +
    "Wait for the signal itself: a port, a line in a log, a file, a process that ends. Or run it in the background and be told."
  );
}

const SSH_RE =
  /^(?:(?:do|then|else|while|until|if|!)\s+)*(?:\S*\/)?(?:(?:ssh|scp|sftp|autossh|mosh|ssh-copy-id)(?=\s)|rsync\s(?:.*\s)?[\w.@-]+:)/;

/**
 * Why a raw SSH connection is refused where the person switched it off, or null. Portal does the
 * same work with limits, a time record and a clear refusal. Git over SSH is not one.
 */
export function rawSsh(cfg: DoorConfig, text: string): string | null {
  if (cfg.no_ssh === null) return null;
  const opens = (part: string): boolean =>
    segments(part).some((seg) => {
      const plain = seg.replace(WRAPPERS, "").trim();
      if (SSH_RE.test(plain)) return true;
      const inner = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-\w*c\s/.test(plain)
        ? shellWords(plain)?.[2]
        : null;
      return inner ? opens(inner) : false;
    });
  return opens(text)
    ? `raw SSH is switched off here: ${cfg.no_ssh} ` +
        "Use: interfusion portal run <computer> '<command>', portal send, portal get or portal update. " +
        "If Portal cannot do it, that is a gap in Portal: say so and fix it there."
    : null;
}

const BROWSER_RE =
  /^(?:(?:npx|bunx|pnpm\s+(?:exec|dlx)|yarn|node)\s+)?(?:\S*\/)?(?:electron|google-chrome(?:-stable)?|chromium|chrome|chrome-headless-shell|firefox)(?=\s|$)|^(?:npx\s+|pnpm\s+(?:exec|dlx)\s+|bunx\s+)?(?:playwright|puppeteer)\b|^open\s(?:.*\s)?-n\w*(?=\s|$)|\s--headless(?:=|\s|$)|\s--remote-debugging-p/i;
const DRIVES_RE =
  /(?:from|require\(|import\(?)\s*["']?(?:playwright|puppeteer|selenium)\b|remote-debugging-p|connectOverCDP|_electron\b/;

const STARTS_RE =
  /^(?:\S*\/)?(?:node|bun|deno|tsx|python[\d.]*|interfusion|door|npm|pnpm|npx|yarn|vp|uv)(?=\s)/;

/** A path as the shell reads it, `~` and `$HOME` being the home folder. */
// `~` in a shell command is the shell's own rule, not a place this product chose.
const atHome = (path: string) => path.replace(/^(?:~|\$HOME)(?=\/|$)/, NodeOS.homedir());

/** Each part of a command, the parts a shell or a `-- command` starts, and the folder it runs in. */
export function* started(cwd: string, text: string): Generator<[string, string]> {
  let dir = cwd;
  for (const raw of segments(text)) {
    const seg = raw.replace(WRAPPERS, "").trim();
    const to = /^cd\s+(\S+)$/.exec(seg)?.[1];
    if (to !== undefined) dir = NodePath.resolve(dir, atHome(to.replace(/^["']|["']$/g, "")));
    yield [seg, dir];
    const words = shellWords(seg);
    if (words === null) continue;
    const cut = STARTS_RE.test(seg) ? words.indexOf("--", 1) : -1;
    const inner = cut > 0 ? words.slice(cut + 1) : words;
    if (
      inner.length > 2 &&
      /^(?:\S*\/)?(?:ba|z|da)?sh$/.test(inner[0]!) &&
      /^-\w*c$/.test(inner[1]!)
    )
      yield* started(dir, inner[2]!);
    else if (cut > 0 && inner.length > 0) yield* started(dir, inner.join(" "));
  }
}

/** Why a command that opens a browser or an app copy of its own is refused, or null. */
export function ownBrowser(cfg: DoorConfig, cwd: string, text: string): string | null {
  if (cfg.no_browser === null) return null;
  const typed = heredocs(text).some(
    ([opening, body]) =>
      segments(opening).some((seg) => RUNNER_RE.test(seg.replace(WRAPPERS, ""))) &&
      DRIVES_RE.test(body),
  );
  if (typed) return `a script typed into the command opens a browser: ${cfg.no_browser}`;
  for (const [seg, dir] of started(cwd, text)) {
    if (READS.test(seg)) continue;
    if (BROWSER_RE.test(seg)) return `this opens a browser or an app copy: ${cfg.no_browser}`;
    const m = RUNNER_RE.exec(seg);
    if (!m) continue;
    const args = shellWords(m[2]!) ?? [];
    const code = args.findIndex((a) => ["-e", "-c", "-p", "--eval", "--print"].includes(a));
    if (code >= 0 && DRIVES_RE.test(args.slice(code + 1).join(" ")))
      return `the code it runs opens a browser: ${cfg.no_browser}`;
    const script = args.find((a) => !a.startsWith("-"));
    if (code >= 0 || script === undefined) continue;
    const file = NodePath.resolve(dir, atHome(script));
    if (!NodeFS.existsSync(file) || !NodeFS.statSync(file).isFile()) continue;
    if (DRIVES_RE.test(NodeFS.readFileSync(file, "utf8").slice(0, 400_000)))
      return `${script} opens a browser: ${cfg.no_browser}`;
  }
  return null;
}

const AGENTS = new Set(["claude", "codex"]);

/** The program one part of a line starts and what it is given, without what stands before it. */
function programOf(seg: string): string[] {
  const words = shellWords(seg) ?? [];
  const drop = (more: (word: string) => boolean) => {
    while (words[0] !== undefined && more(words[0])) words.shift();
  };
  // A loop's word, settings, and what `env` is told before it names the program.
  drop((word) => {
    if (word === "-u") words.splice(1, 1);
    return /^(?:do|then|else|while|until|if|!)$|^\w+=|^-/.test(word);
  });
  if (/^(?:npx|bunx)$/.test(words[0] ?? "")) words.shift();
  // How that program starts another one, as npx and bunx do; nothing of ours is named.
  else if (words[0] === "pnpm" && /^(?:exec|dlx)$/.test(words[1] ?? "")) words.splice(0, 2);
  else return words;
  drop((word) => word.startsWith("-"));
  return words;
}

/**
 * Whether the shell starts an agent here: by the program of each part, also of one in `$(…)`, and
 * never by a word in a search, a message or a file.
 */
export function startsAgent(cwd: string, text: string): boolean {
  const inner = [...dropHeredocs(text).matchAll(/\$\(([^()]*)\)/g)].map(([, part]) => part!);
  for (const part of [text, ...inner])
    for (const [seg] of started(cwd, part)) {
      const [program = "", ...given] = programOf(seg);
      const asks = given.length === 1 && /^(?:--version|--help|-[vh])$/.test(given[0]!);
      if (AGENTS.has(NodePath.basename(program)) && !asks) return true;
    }
  return false;
}

const TEST_RE =
  /^(?:\S*\/)?node\s(?:.*\s)?--test\b|^(?:\S*\/)?node\s+\S*\.test\.[cm]?[jt]s\b|^(?:\S*\/)?pytest\b|^(?:\S*\/)?python[\d.]*\s+(?:-I\s+)?-m\s+(?:pytest|unittest)\b|^(?:npm|pnpm|yarn|bun)\s+(?:-\S+\s+)*(?:run\s+)?test(?:[:-]\S+)?(?=\s|$)|^(?:(?:npx|bunx|pnpm\s+(?:exec|dlx)|yarn)\s+)?(?:\S*\/)?(?:vitest|jest|mocha|ava)(?=\s|$)|^(?:\S*\/)?vp\s+test\b|^(?:cargo|swift|go|deno)\s+test\b/;

/** Why an automated test run is refused, or null. A project's own test kinds are asked too. */
export function testsOff(cfg: DoorConfig, cwd: string, text: string): string | null {
  if (cfg.no_tests === null) return null;
  for (const [seg] of started(cwd, text))
    if (TEST_RE.test(seg)) return `automated tests are switched off here: ${cfg.no_tests}`;
  return null;
}

/** Why an agent may not run this at all, wherever it starts it; null: it may. */
export const switchedOff = (cfg: DoorConfig, cwd: string, text: string): string | null =>
  rawSsh(cfg, text) ??
  guessedWait(cfg, text) ??
  ownBrowser(cfg, cwd, text) ??
  testsOff(cfg, cwd, text);
