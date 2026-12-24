/**
 * Pure edits of a provider's own config text, each using the provider's own
 * switch and leaving the rest of the file as it was. They throw when the file
 * is not in a shape they can change safely.
 */
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function readJson(text: string): Record<string, unknown> {
  const errors: Array<ParseError> = [];
  const value: unknown = parseJsonc(text.trim() === "" ? "{}" : text, errors);
  if (errors.length > 0 || !isRecord(value)) throw new Error("This file is not valid JSON.");
  return value;
}

export function editJson(
  text: string,
  path: ReadonlyArray<string | number>,
  value: unknown,
  insert = false,
): string {
  readJson(text);
  const source = text.trim() === "" ? "{}\n" : text;
  const indent = /\n([ \t]+)\S/.exec(source)?.[1] ?? "  ";
  return applyEdits(
    source,
    modify(source, [...path], value, {
      isArrayInsertion: insert,
      formattingOptions: { insertSpaces: !indent.startsWith("\t"), tabSize: indent.length },
    }),
  );
}

export function readToml(text: string): Record<string, unknown> {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    throw new Error("This file is not valid TOML.");
  }
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function codexMcpEnabled(text: string, name: string): boolean {
  const servers = readToml(text).mcp_servers;
  const server = isRecord(servers) ? servers[name] : undefined;
  return !(isRecord(server) && server.enabled === false);
}

/** Codex's `enabled = false` in the server's own table. */
export function setCodexMcpEnabled(text: string, name: string, enabled: boolean): string {
  const lines = text.split("\n");
  const key = `(?:${escape(name)}|"${escape(name)}"|'${escape(name)}')`;
  const header = new RegExp(`^\\s*\\[mcp_servers\\.${key}\\]\\s*(?:#.*)?$`);
  const start = lines.findIndex((line) => header.test(line));
  if (start < 0) throw new Error("This server is written in a way that can't be switched safely.");
  let end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const own = lines.findIndex(
    (line, index) => index > start && index < end && /^\s*enabled\s*=/.test(line),
  );
  if (own >= 0) lines.splice(own, 1);
  if (!enabled) lines.splice(start + 1, 0, "enabled = false");
  const next = lines.join("\n");
  if (codexMcpEnabled(next, name) !== enabled) {
    throw new Error("This server is written in a way that can't be switched safely.");
  }
  return next;
}

export function codexDisabledSkills(text: string): ReadonlySet<string> {
  const skills = readToml(text).skills;
  const config = isRecord(skills) && Array.isArray(skills.config) ? skills.config : [];
  const off = new Set<string>();
  for (const entry of config) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    if (entry.enabled === false) off.add(entry.name);
    else off.delete(entry.name);
  }
  return off;
}

const codexSkillBlock = (name: string) =>
  `[[skills.config]]\nname = ${JSON.stringify(name)}\nenabled = false\n`;

export function setCodexSkillEnabled(text: string, name: string, enabled: boolean): string {
  const block = codexSkillBlock(name);
  const base = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  const next = enabled
    ? base.replaceAll(`\n${block}`, "").replaceAll(block, "")
    : `${base}\n${block}`;
  if (codexDisabledSkills(next).has(name) === enabled) {
    throw new Error("This skill is switched in a way that can't be changed safely here.");
  }
  return next;
}

const BLOCK_START = "<!-- interfusion:start (added by Interfusion; switch it off there) -->";
const BLOCK_END = "<!-- interfusion:end -->";

export const hasMarkedBlock = (text: string) => text.includes(BLOCK_START);

/** Adds, replaces or (with empty content) removes Interfusion's block in an instructions file. */
export function setMarkedBlock(text: string, content: string): string {
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END);
  let rest = text;
  if (start >= 0) {
    if (end < start) throw new Error("The Interfusion block in this file was edited by hand.");
    const before = text.slice(0, start).replace(/\n\n$/, "\n");
    rest = before + text.slice(end + BLOCK_END.length).replace(/^\n/, "");
  }
  if (content === "") return rest;
  const gap = rest === "" ? "" : rest.endsWith("\n") ? "\n" : "\n\n";
  return `${rest}${gap}${BLOCK_START}\n${content}\n${BLOCK_END}\n`;
}

const SECRET = "(?:token|key|secret|password|authorization|credential)";
/** `name = value` and `"name": "value"`, where the name speaks of a secret. */
const NAMED = new RegExp(
  `([\\w-]*${SECRET}[\\w-]*["']?\\s*[:=]\\s*)(["']?)[^"',\\s][^"',]*\\2`,
  "gi",
);
/** `--token value`, also as two texts of a list. */
const FLAG = new RegExp(`(--?[\\w-]*${SECRET}[\\w-]*["']?[\\s,=]+["']?)[^\\s"',]+`, "gi");
const BEARER = /(\bbearer\s+)[^\s"',]+/gi;
/** A key on its own: a known start, or letters and digits in one long run. */
const KEY_LIKE =
  /\b(?:sk|pk|rk|ghp|gho|xox[a-z]|glpat)[-_][\w-]{12,}|\b(?=\w*\d)(?=\w*[A-Za-z])\w{28,}\b/g;
const FLAG_AT_END = new RegExp(`--?[\\w-]*${SECRET}[\\w-]*["'],?\\s*$`, "i");

/** Keeps values that may be secrets out of what is sent to a client. */
export const redactLine = (line: string): string =>
  line
    .replace(KEY_LIKE, "•••")
    .replace(NAMED, "$1$2•••$2")
    .replace(FLAG, "$1•••")
    .replace(BEARER, "$1•••");

/** The same for lines that belong together, where a flag and its value can be on two of them. */
export const redactLines = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.map((line, at) =>
    FLAG_AT_END.test(lines[at - 1] ?? "")
      ? line.replace(/(["'])[^"']+\1/, "$1•••$1")
      : redactLine(line),
  );
