/** Whether a command needs the person's yes first. Code only: no model, no tokens. */
import { tokenizeCliArgs } from "./cliArgs.ts";
import table from "./risky.json" with { type: "json" };

const RISKY = table.risky.map(({ why, match }) => ({
  why,
  patterns: match.map((pattern) => new RegExp(pattern)),
}));

/** The one command a shell part runs, without the wrappers around it. */
function normalise(part: string): string {
  let command = part.trim();
  for (let last = ""; last !== command;) {
    last = command;
    command = command
      .replace(/^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/, "")
      .replace(/^env\s+(?:(?:-i|--ignore-environment|-u\s+\S+|--unset=\S+|--)\s+)*/, "")
      .replace(/^(?:time|nice|exec|command|nohup|builtin)\s+(?:--\s+)?/, "")
      .replace(/^timeout\s+\d+(?:\.\d+)?[smhd]?\s+/, "")
      .replace(/^["']([^"'\s]+)["'](?=\s|$)/, "$1")
      .replace(/^(npx|bunx|pnpm\s+exec|pnpm\s+dlx|vp\s+exec)\s+(-\S+\s+)*/, "")
      .replace(/^(?:ba|da|z|k)?sh\s+-\w*c\s+(?:--\s+)?(["'])([\s\S]*)\1$/, "$2")
      .replace(/^python3?\s+(-I\s+)?-m\s+/, "")
      .replace(/^(\S*\/)(?=[^/\s]+(\s|$))/, "");
  }
  return command.replace(/\s+/g, " ");
}

/** Splits at `&&`, `||`, `|`, `;` and newlines outside quotes, so `grep -E "a|b"` stays one step. */
function split(text: string): Array<string> {
  const parts = [""];
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const pair = char + (text[i + 1] ?? "");
    if (quote === "" && (pair === "&&" || pair === "||")) {
      parts.push("");
      i++;
    } else if (quote === "" && "|;&()\n".includes(char)) {
      parts.push("");
    } else {
      if (char === "\\" && quote !== "'") {
        parts[parts.length - 1] += pair;
        i++;
        continue;
      }
      if (quote === "" && (char === '"' || char === "'")) quote = char;
      else if (char === quote) quote = "";
      parts[parts.length - 1] += char;
    }
  }
  return parts;
}

/** Each normalised step, with the body of a `bash -c '…'` wrapper split into its own steps. */
function steps(command: string, depth = 0): Array<string> {
  return split(command).flatMap((part) => {
    const normal = normalise(part);
    return depth < 4 && split(normal).length > 1 ? steps(normal, depth + 1) : [normal];
  });
}

const run = (normal: string) => !/ (--version|--help|--dry-run)( |$)/.test(normal);

function remoteWork(command: string): boolean {
  if (!/^(?:ssh|mosh|scp|rsync) /.test(command)) return false;
  const [program, ...args] = tokenizeCliArgs(command);
  if (program === "scp" || program === "rsync") {
    return args.some((arg) => /^(?:[\w.-]+@)?(?:\[[^\]]+\]|[^/:\s]+):/.test(arg));
  }
  // A host alone opens a login. Skip option arguments before looking for the remote command.
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return i + 2 < args.length;
    if (!arg.startsWith("-")) return i + 1 < args.length;
    if (/^-oRemoteCommand=/i.test(arg) || /^RemoteCommand=/i.test(args[i + 1] ?? "")) return true;
    if (/^-[BbcDEeFIiJLlmOopQRSWw]$/.test(arg) || arg === "--port") i++;
  }
  return false;
}

/** Why a command needs the person's yes, or null. */
export function riskyStep(text: string): string | null {
  // The quote-blind split too: an unbalanced quote (a heredoc's apostrophe) must not hide a step.
  const all = [...steps(text), ...text.split(/[;&|()\n`]/).map(normalise)];
  for (const step of all) {
    const normal = normalise(step.replace(/^sudo\s+(?:(?:-u\s+\S+|-n|-E|--)\s+)*/, ""));
    if (remoteWork(normal)) return "work on other machines goes through Workers";
    const known = run(step) && RISKY.find((one) => one.patterns.some((each) => each.test(step)));
    if (known) return known.why;
  }
  return null;
}
