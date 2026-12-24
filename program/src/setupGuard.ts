/**
 * Whether what an agent is about to do changes its own setup around Interfusion. Reading never does.
 * It keeps an agent on the way where the person sees the lines, and is no wall against a program
 * that hides what it writes. Such a change is still noted as made outside (`setup.ts`).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { heredocs, RUNNER_RE, shellWords, started } from "../lib/machine/index.ts";
import * as Edits from "../lib/shared/agentSetup/configEdits.ts";
import * as Predicate from "effect/Predicate";

import type { Before } from "./machine.ts";
import { homesOf, textAt } from "./homes.ts";

type Kind = "hook" | "skill" | "plugin" | "mcp" | "job";
type Tool = "claude" | "codex";
type Said = Partial<Record<Kind, unknown>>;
/** A place that holds setup. With `read` the file holds other things too. */
interface Place {
  readonly path: string;
  readonly kind: Kind;
  readonly tool?: Tool;
  readonly read?: (text: string) => Said;
}
interface Found {
  readonly kind: Kind;
  readonly tool?: Tool | undefined;
  /** The file whose lines could not be told apart. */
  readonly mixed?: string;
}
/** Where the agent is, and what is setup there. `goes`: the path is taken away with all in it. */
interface Where {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly placeOf: (path: string, goes?: boolean) => Place | null;
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) ? (value as Record<string, unknown>) : {};

const claudeSettings = (text: string): Said => {
  const all = Edits.readJson(text);
  return {
    hook: [all["hooks"], all["disableAllHooks"]],
    plugin: [all["enabledPlugins"], all["extraKnownMarketplaces"]],
    skill: all["skillOverrides"],
    mcp: [
      all["enableAllProjectMcpServers"],
      all["enabledMcpjsonServers"],
      all["disabledMcpjsonServers"],
    ],
  };
};
const claudeState = (text: string): Said => {
  const all = Edits.readJson(text);
  const projects = Object.entries(record(all["projects"])).map(([folder, one]) => {
    const { mcpServers, enabledMcpjsonServers, disabledMcpjsonServers } = record(one);
    return [folder, mcpServers, enabledMcpjsonServers, disabledMcpjsonServers];
  });
  return { mcp: [all["mcpServers"], projects.filter(([, ...said]) => said.some(Boolean))] };
};
const sharedServers = (text: string): Said => ({ mcp: Edits.readJson(text)["mcpServers"] });
const hookFile = (text: string): Said => ({ hook: Edits.readJson(text)["hooks"] });
const codexSettings = (text: string): Said => {
  const all = Edits.readToml(text);
  const features = record(all["features"]);
  return {
    hook: [all["hooks"], all["notify"], features["hooks"]],
    mcp: all["mcp_servers"],
    plugin: [all["plugins"], all["marketplaces"], features["plugins"]],
    skill: all["skills"],
  };
};

/** Where a path really is. What is not there yet is where its folder is. */
function real(path: string): string {
  try {
    return NodeFS.realpathSync(path);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    const folder = NodePath.dirname(path);
    return folder === path ? path : NodePath.join(real(folder), NodePath.basename(path));
  }
}
const under = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}${NodePath.sep}`);

/** The person's own places, and those of the project the agent works in. */
function placesOf(cwd: string, env: Where["env"]): Where["placeOf"] {
  const { claude, claudeJson, codex, agents } = homesOf(env);
  const at = NodePath.join;
  const home = NodeOS.homedir();
  const known = (one: Place) => ({ ...one, real: real(one.path) });
  const folders = (
    [
      { path: at(claude, "skills"), kind: "skill", tool: "claude" },
      // Claude reads its commands as skills.
      { path: at(claude, "commands"), kind: "skill", tool: "claude" },
      { path: at(claude, "plugins"), kind: "plugin", tool: "claude" },
      { path: at(codex, "skills"), kind: "skill", tool: "codex" },
      { path: at(codex, "prompts"), kind: "skill", tool: "codex" },
      { path: at(codex, "plugins"), kind: "plugin", tool: "codex" },
      { path: at(agents, "skills"), kind: "skill", tool: "codex" },
      // These folders are fixed by the systems themselves.
      { path: at(home, ".config", "systemd", "user"), kind: "job" },
      { path: at(home, ".config", "autostart"), kind: "job" },
      { path: at(home, "Library", "LaunchAgents"), kind: "job" },
    ] satisfies ReadonlyArray<Place>
  ).map(known);
  const settings = { kind: "hook", tool: "claude", read: claudeSettings } as const;
  const config = { kind: "hook", tool: "codex", read: codexSettings } as const;
  const hooks = { kind: "hook", tool: "codex", read: hookFile } as const;
  const files: Array<Place> = [
    { path: at(claude, "settings.json"), ...settings },
    { path: at(claude, "settings.local.json"), ...settings },
    { path: claudeJson, kind: "mcp", tool: "claude", read: claudeState },
    { path: at(codex, "config.toml"), ...config },
    { path: at(codex, "hooks.json"), ...hooks },
  ];
  // An agent loads these from its folder and those above it, and from no other.
  for (let folder = NodePath.resolve(cwd); ; folder = NodePath.dirname(folder)) {
    files.push(
      { path: at(folder, ".claude", "settings.json"), ...settings },
      { path: at(folder, ".claude", "settings.local.json"), ...settings },
      { path: at(folder, ".mcp.json"), kind: "mcp", tool: "claude", read: sharedServers },
      { path: at(folder, ".codex", "config.toml"), ...config },
      { path: at(folder, ".codex", "hooks.json"), ...hooks },
    );
    if (folder === NodePath.dirname(folder)) break;
  }
  const single = files.map(known);
  // What a plugin keeps for itself is not the plugin.
  const data = real(at(claude, "plugins", "data"));

  return (path, goes = false) => {
    // The name itself, which may be a link: what a linked skill leads to is worked on where it lives.
    const name = at(real(NodePath.dirname(path)), NodePath.basename(path));
    if (under(name, data)) return null;
    const holds = (one: string) => goes && under(one, name) && NodeFS.existsSync(one);
    const folder = folders.find((one) => under(name, one.real) || holds(one.real));
    if (folder !== undefined) return folder;
    const target = real(path);
    const whole = [".claude", ".codex"].includes(NodePath.basename(name));
    return single.find((one) => one.real === target || (whole && holds(one.real))) ?? null;
  };
}

/** A change that does not say what will be in the file. */
const unread = (place: Place): Found =>
  place.read === undefined ? place : { ...place, mixed: place.path };
/** What of a file an edit changes, when that is setup. */
function changed(place: Place, before: string, after: string): Found | null {
  if (place.read === undefined) return place;
  if (before === after) return null;
  let was: Said;
  let is: Said;
  try {
    was = place.read(before);
    is = place.read(after);
  } catch {
    // A file that cannot be read before or after: nobody can say that its hooks stay.
    return unread(place);
  }
  const kind = (Object.keys(is) as Array<Kind>).find(
    (one) => JSON.stringify(was[one]) !== JSON.stringify(is[one]),
  );
  return kind === undefined ? null : { kind, tool: place.tool };
}

/** Claude's own tools for files. An edit that does not fit fails by itself and changes nothing. */
function byEdit(name: string, input: Before["tool_input"], where: Where): Found | null {
  const path = NodePath.resolve(where.cwd, String(input["file_path"]));
  const place = where.placeOf(path);
  if (place?.read === undefined) return place;
  const before = textAt(path);
  if (name === "Write") return changed(place, before, String(input["content"]));
  const edits = Array.isArray(input["edits"]) ? input["edits"].map(record) : [input];
  const after = edits.reduce<string>((text, edit) => {
    const [from, to] = [String(edit["old_string"]), String(edit["new_string"])];
    if (from === "") return text === "" ? to : text;
    return edit["replace_all"] === true
      ? text.replaceAll(from, () => to)
      : text.replace(from, () => to);
  }, before);
  return changed(place, before, after);
}

/** Codex's own way to write files: one text that names each file and its lines. */
function byPatch(patch: string, where: Where): Found | null {
  for (const part of patch.split(/^\*\*\* (?=(?:Add|Update|Delete) File: )/m).slice(1)) {
    const [head = "", ...lines] = part.split("\n");
    const [, what = "", name = ""] = /^(\w+) File: (.+?)\s*$/.exec(head) ?? [];
    const path = NodePath.resolve(where.cwd, name);
    const moved = lines.map((one) => /^\*\*\* Move to: (.+?)\s*$/.exec(one)?.[1]).find(Boolean);
    const place =
      (moved === undefined ? null : where.placeOf(NodePath.resolve(where.cwd, moved))) ??
      where.placeOf(path);
    if (place === null) continue;
    const found =
      moved !== undefined || place.read === undefined
        ? unread(place)
        : patched(place, what, textAt(path), lines);
    if (found !== null) return found;
  }
  return null;
}
function patched(place: Place, what: string, before: string, lines: ReadonlyArray<string>) {
  if (what === "Delete") return changed(place, before, "");
  const only = (some: ReadonlyArray<string>, marks: string) =>
    some
      .filter((one) => marks.includes(one[0] ?? " "))
      .map((one) => one.slice(1))
      .join("\n");
  const body = lines.filter((one) => !one.startsWith("***"));
  if (what === "Add") return changed(place, before, only(body, "+"));
  let after = before;
  for (const hunk of body.join("\n").split(/^@@.*\n/m)) {
    const some = hunk.replace(/\n$/, "").split("\n");
    if (!some.some((one) => /^[-+]/.test(one))) continue;
    const from = only(some, " -");
    // Codex also takes lines that fit only roughly, so what comes out is not known here.
    if (!after.includes(from)) return unread(place);
    after = after.replace(from, () => only(some, " +"));
  }
  return changed(place, before, after);
}

/** The files a command writes to with `>`, and the rest of it. */
function redirected(text: string): { readonly files: Array<string>; readonly rest: string } {
  const files: Array<string> = [];
  let rest = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const one = text[i]!;
    if (quote !== "'" && one === "\\") rest += one + (text[++i] ?? "");
    else if (quote === "" && one === ">") {
      const [all, name] = /^>[>|]?\s*((?:"[^"]*"|'[^']*'|[^\s"'<>])+)?/.exec(text.slice(i))!;
      i += all.length - 1;
      rest += " ";
      if (name !== undefined && !name.startsWith("&")) files.push(name.replace(/["']/g, ""));
    } else {
      if (one === quote) quote = "";
      else if (quote === "" && (one === '"' || one === "'")) quote = one;
      rest += one;
    }
  }
  return { files, rest };
}

const EVERY = /^(?:mkdir|touch|truncate|tee|sponge|patch)$/;
const GOES = /^(?:rm|rmdir|unlink|shred)$/;
const COPIES = /^(?:cp|mv|ln|install|rsync)$/;
const IN_PLACE = /^(?:g?sed|perl|yq|tomlq)$/;
/** The option after which a program names what it writes. */
const NAMED: Readonly<Record<string, RegExp>> = {
  curl: /^(?:-\w*o|--output)$/,
  wget: /^(?:-\w*O|-P|--output-document|--directory-prefix)$/,
  tar: /^(?:-C|--directory)$/,
  unzip: /^-d$/,
};

interface Writes {
  readonly to?: ReadonlyArray<string>;
  /** Taken away from where they are. */
  readonly gone?: ReadonlyArray<string>;
}
/** The paths a command writes to or takes away. */
function writesOf(program: string, args: ReadonlyArray<string>, dir: string): Writes {
  const plain = args.filter((one) => !/^[-<]/.test(one));
  if (EVERY.test(program)) return { to: plain };
  if (GOES.test(program)) return { gone: plain };
  if (IN_PLACE.test(program))
    return args.some((one) => /^(?:-[a-z0-9]{0,4}i(?:$|\.)|--in-?place)/.test(one))
      ? { to: plain }
      : {};
  if (program === "find")
    return args.some((one) => one === "-delete" || one === "rm") ? { gone: plain } : {};
  if (program === "git" && plain[0] === "clone")
    return { to: [plain.length > 2 ? plain.at(-1)! : "clone"] };
  if (COPIES.test(program)) {
    const into = args.findIndex((one) => one === "-t" || one === "--target-directory");
    const to = into < 0 ? plain.at(-1) : args[into + 1];
    if (to === undefined) return {};
    const from = plain.filter((one) => one !== to);
    // Into a folder each thing keeps its name.
    const folder =
      to.endsWith("/") ||
      NodeFS.statSync(NodePath.resolve(dir, to), { throwIfNoEntry: false })?.isDirectory() === true;
    const named = from
      .filter((one) => !(program === "rsync" && one.endsWith("/")))
      .map((one) => NodePath.join(to, NodePath.basename(one)));
    return { to: folder ? [to, ...named] : [to], gone: program === "mv" ? from : [] };
  }
  const option = NAMED[program];
  return option === undefined
    ? {}
    : { to: args.filter((_, at) => option.test(args[at - 1] ?? "")) };
}

const RUNS = /^(?:(?:npx|bunx|(?:pnpm|yarn)\s+(?:exec|dlx))\s+(?:-\S+\s+)*|sudo\s+(?:-\S+\s+)*)+/;
const AGENTS = /^(?:claude|codex|claude-code)$/;
const MCP = /^(?:add|add-json|add-from-claude-desktop|remove|reset-project-choices)$/;
const PLUGIN =
  /^(?:install|i|add|uninstall|remove|rm|enable|disable|update|upgrade|prune|autoremove)$/;
const UNITS = "enable disable reenable mask unmask link edit preset revert".split(" ");

/** Programs that change setup by what they are asked to do. */
function asked(program: string, args: ReadonlyArray<string>): Found | null {
  const has = (...some: ReadonlyArray<string>) => args.some((one) => some.includes(one));
  if (has("--help", "-h")) return null;
  const job = (yes: boolean): Found | null => (yes ? { kind: "job" } : null);
  if (AGENTS.test(program)) {
    const tool = program === "codex" ? "codex" : "claude";
    const at = args.findIndex((one) => /^(?:mcp|plugins?|features)$/.test(one));
    // Words of a message are not a command.
    if (at < 0 || args.slice(0, at).some((one) => /\s/.test(one))) return null;
    const [area = "", first = "", second = ""] = args.slice(at);
    if (area === "mcp") return MCP.test(first) ? { kind: "mcp", tool } : null;
    if (area !== "features")
      return PLUGIN.test(first === "marketplace" ? second : first)
        ? { kind: "plugin", tool }
        : null;
    const kind = second === "hooks" ? "hook" : second === "plugins" ? "plugin" : null;
    return kind !== null && /^(?:enable|disable)$/.test(first) ? { kind, tool } : null;
  }
  switch (program) {
    case "skills":
      return has("-g", "--global") &&
        /^(?:a|add|i|install|rm|remove|update|upgrade)$/.test(args[0]!)
        ? { kind: "skill" }
        : null;
    case "crontab":
      return job(!has("-l"));
    case "at":
    case "batch":
      return job(!args.some((one) => /^-[lcrdV]$/.test(one)));
    case "launchctl":
      return job(
        /^(?:load|unload|bootstrap|bootout|enable|disable|submit|remove)$/.test(args[0] ?? ""),
      );
    case "systemctl":
      return job(has("--user") && has(...UNITS));
    case "systemd-run":
      return job(args.some((one) => /^--(?:on-|timer-property)/.test(one)));
    case "schtasks":
      return job(args.some((one) => /^\/(?:create|change|delete)$/i.test(one)));
    default:
      return null;
  }
}

/** Between two pieces of one path, as `join` and `/` take them. */
const PIECE =
  /["'`]\s*[,/]\s*["'`](?=(?:\.claude|\.codex|\.agents|\.config|\.mcp\.json|settings|skills|plugins|commands|prompts|config\.toml|hooks\.json|systemd|user|autostart|LaunchAgents)\b)/g;
/** Ways to write or take away the place that is marked with its number. */
const WRITES = [
  /\b(?:writeFile|appendFile|outputFile|writeTextFile|createWriteStream|rm|rmdir|unlink|mkdir|remove|rmtree|makedirs|truncate|rename|move)(?:Sync)?\([^,§]*§(\d+)§/,
  /\bBun\.write\([^,§]*§(\d+)§/,
  /\bopen(?:Sync)?\([^,§]*§(\d+)§[^,\n]*,\s*(?:mode\s*=\s*)?["'](?:[wax]|r\+)/,
  /\b(?:rename|copyFile|cp|symlink|copy2?|copytree|move|link)(?:Sync)?\([^,\n]*,[^,§\n]*§(\d+)§/,
  /§(\d+)§[^\n;]*?\.(?:write_text|write_bytes|unlink|mkdir|touch|symlink_to)\(/,
  /§(\d+)§[^\n;,]*?\.open\(\s*["'][wax]/,
];

/** Code typed into the command that writes to a place it names itself. */
function byCode(code: string, pathOf: (word: string) => string, where: Where): Found | null {
  const found: Array<Place> = [];
  const marked = code
    .replace(PIECE, "/")
    .replace(/(["'`])((?:\\.|(?!\1).)*?)\1/g, (all: string, _, said: string) => {
      const word = said.replace(/^\$\{[^}]*\}\//, "~/");
      if (!/[./]/.test(word)) return all;
      const place =
        where.placeOf(pathOf(word)) ??
        (/^\.(?:claude|codex|agents|config)\b/.test(word)
          ? where.placeOf(pathOf(`~/${word}`))
          : null);
      return place === null ? all : `§${found.push(place) - 1}§`;
    });
  // A name that was given such a path stands for it. One that was given what is in it does not.
  const named = marked.split(/[\n;]/).reduce((text, one) => {
    const [, name, at] = /(\w+)\s*=(?!=)[^§]*§(\d+)§/.exec(one) ?? [];
    return name === undefined || /open|read|load|parse/i.test(one)
      ? text
      : text.replace(new RegExp(`\\b${name}\\b(?!\\s*=[^=])`, "g"), `§${at}§`);
  }, marked);
  const at = WRITES.map((one) => one.exec(named)?.[1]).find((one) => one !== undefined);
  return at === undefined ? null : unread(found[Number(at)]!);
}

function byShell(command: string, where: Where): Found | null {
  const home = NodeOS.homedir();
  const known = new Map<string, string>([["HOME", home]]);
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    const value = where.env[name];
    if (value !== undefined) known.set(name, value);
  }
  const filled = (word: string) =>
    word
      .replace(/^~(?=\/|$)/, home)
      .replace(/\$(\w+)/g, (all, name: string) => known.get(name) ?? all);
  // The reader of shell lines takes a brace for the start of a group.
  const text = command.replace(/\$\{(\w+)\}(?!\w)/g, (_, name: string) => `$${name}`);
  const docs = heredocs(text);
  for (const [opening, body] of docs) {
    const found = /(?:^|[\s;&|])apply_?patch\s/.test(opening) ? byPatch(body, where) : null;
    if (found !== null) return found;
  }
  for (const [part, dir] of started(where.cwd, text)) {
    const pathOf = (word: string) => NodePath.resolve(dir, filled(word));
    const [, name, value] = /^(?:export\s+)?(\w+)=("[^"]*"|'[^']*'|\S+)$/.exec(part) ?? [];
    if (name !== undefined) known.set(name, filled(value!.replace(/^["']|["']$/g, "")));
    const { files, rest } = redirected(part.replace(RUNS, ""));
    const words = shellWords(rest);
    // A quote that does not close: no shell runs this.
    if (words === null) continue;
    const [first = "", ...args] = words;
    const program = NodePath.basename(first).replace(/(.)@.*$/, "$1");
    const found = asked(program, args);
    if (found !== null) return found;
    const { to = [], gone = [] } = writesOf(program, args.map(filled), dir);
    const place =
      [...files, ...to].map((one) => where.placeOf(pathOf(one))).find((one) => one !== null) ??
      gone.map((one) => where.placeOf(pathOf(one), true)).find((one) => one !== null);
    if (place !== undefined) return unread(place);
    if (!RUNNER_RE.test(part)) continue;
    const typed = args.findIndex((one) => /^(?:-[ecp]|--eval|--print)$/.test(one));
    const fed = part.includes("<<") ? docs.filter(([opening]) => opening.includes(part)) : [];
    for (const code of [...(typed < 0 ? [] : [args[typed + 1] ?? ""]), ...fed.map(([, b]) => b)]) {
      const writes = byCode(code, pathOf, where);
      if (writes !== null) return writes;
    }
  }
  return null;
}

const NAMES: Record<Kind, string> = {
  hook: "Hooks",
  skill: "Skills",
  plugin: "Plugins",
  mcp: "Tool servers",
  job: "Jobs that start by themselves",
};
/** The command that does it instead. */
function instead({ kind, tool = "claude" }: Found): string {
  const why = `--why "<why, in one line>"`;
  const known = `For one that is there: interfusion setup list --kind ${kind}, then interfusion setup set <id> on|off ${why}`;
  const gone = `or interfusion setup remove <id> ${why}`;
  switch (kind) {
    case "hook":
      return `To add one: interfusion setup add hook --tool ${tool} --name <event> --matcher <tools> --command "<command>" ${why}. ${known}, ${gone}.`;
    case "mcp":
      return `To add one: interfusion setup add mcp --tool ${tool} --name <name> --command "<command>" (or --url <url>) ${why}. ${known}, ${gone}.`;
    case "skill":
      return `To add one: write its folder in your project, then interfusion setup add skill --tool ${tool} --from <folder> ${why}. ${known}, ${gone}. To change one, remove it and add the new folder.`;
    case "plugin":
      return `${known}. Only the person adds or removes one, in the agent itself: tell them which.`;
    case "job":
      return `Use: interfusion schedule create "<title>" --when "<when>" --message "<message>" (or --command "<command>"). It starts once the person switches it on. A job of the computer itself is the person's to change: tell them which.`;
  }
}

const EDITS = new Set(["Write", "Edit", "MultiEdit"]);
const TRIGGERS = /^(?:create|update|create_webhook_trigger)$/;

function find(event: Before): Found | null {
  const { tool_name: name, tool_input: input, cwd } = event;
  if (name === "CronCreate") return { kind: "job" };
  if (name === "RemoteTrigger")
    return TRIGGERS.test(String(input["action"])) ? { kind: "job" } : null;
  const env = {
    // The agent's own variables for its folders, read as the agent reads them.
    ...process.env,
    ...(event.claude_home === undefined ? {} : { CLAUDE_CONFIG_DIR: event.claude_home }),
    ...(event.codex_home === undefined ? {} : { CODEX_HOME: event.codex_home }),
  };
  const where: Where = { cwd, env, placeOf: placesOf(cwd, env) };
  if (EDITS.has(name)) return byEdit(name, input, where);
  if (typeof input["patch"] === "string") return byPatch(input["patch"], where);
  const command = input["command"] ?? input["cmd"];
  if (command === undefined) return null;
  return byShell(Array.isArray(command) ? command.join(" ") : String(command), where);
}

/** Why an agent may not do this, or null: it may. `why` is the person's own reason. */
export function setupRefusal(why: string | null, event: Before): string | null {
  const found = why === null ? null : find(event);
  if (why === null || found === null) return null;
  const other =
    found.mixed === undefined
      ? ""
      : ` For anything else in ${found.mixed}, use your own tool for editing files, which shows the lines it changes.`;
  const said = why.replace(/([^.!?])$/, "$1.");
  return `${NAMES[found.kind]} change only through Interfusion here: ${said} ${instead(found)} Reading is always free.${other}`;
}
