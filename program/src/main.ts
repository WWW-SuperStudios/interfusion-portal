#!/usr/bin/env node
/** `interfusion-portal`: the program that looks after the computers, and the command that asks it. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadlinePromises from "node:readline/promises";
import * as NodeTty from "node:tty";

import packageJson from "../package.json" with { type: "json" };

import { alone } from "./alone.ts";
import { check } from "./checkAlone.ts";
import { COMMANDS, type Typed } from "./commandTable.ts";
import { hereFrom, readHere, writeHere } from "./here.ts";
import { ask, type Told, usualFolder } from "./holding.ts";
import { knock, knockFrom } from "./knocking.ts";
import { type Holder, holderOf } from "./portalFile.ts";
import { Programs } from "./program.ts";
import { Refused } from "./refused.ts";
import { logOf, portalOff, portalOn, saysReady } from "./service.ts";
import { visible } from "./visible.ts";

const NAME = "interfusion-portal";
const words = process.argv.slice(2);
/** Taken out wherever it stands: another folder is only for trying it out. */
const taken = (flag: string): string | undefined => {
  const at = words.indexOf(flag);
  return at === -1 ? undefined : words.splice(at, 2)[1];
};
const folder = NodePath.resolve(taken("--home") ?? usualFolder());
const linkPort = taken("--link-port");
const json = words.includes("--json") && words.splice(words.indexOf("--json"), 1).length > 0;

const lineOf = ({ name, args }: Typed) =>
  [
    NAME,
    name,
    ...args.map((one) => (one.endsWith("?") ? `[${one.slice(0, -1)}]` : `<${one}>`)),
  ].join(" ");
const usage = (one: Typed): string => {
  const flags = Object.entries(one.flags).map(
    ([name, [value, about]]) =>
      [`--${name}${value === "yes" ? "" : ` <${value}>`}`, about] as const,
  );
  const wide = Math.max(0, ...flags.map(([flag]) => flag.length));
  return [
    lineOf(one),
    `  ${one.about}`,
    ...flags.map(([flag, about]) => `  ${flag.padEnd(wide)}  ${about}`),
  ].join("\n");
};
function help(): string {
  const of = (side: Typed["side"]) => COMMANDS.filter((one) => one.side === side);
  const wide = Math.max(
    ...COMMANDS.filter(({ side }) => side !== "inner").map((one) => lineOf(one).length),
  );
  const table = (side: Typed["side"]) =>
    of(side)
      .map((one) => `  ${lineOf(one).padEnd(wide)}  ${one.about}`)
      .join("\n");
  return [
    "Portal lets Claude and Codex work on your other computers.",
    "",
    "A computer is a home, which sends work, or a helper, which takes it. It may be both.",
    `  ${NAME} invite   on the one you work at: makes it a home and gives you one line`,
    `  ${NAME} join     on the other one: makes it a helper, with that line's invitation`,
    "",
    `Home:\n${table("home")}`,
    `Helper:\n${table("helper")}`,
    `Both:\n${table("both")}`,
    "",
    `${NAME} <command> --help says more. --json gives the whole answer.`,
  ].join("\n");
}

/** What was typed, by the names in the table. */
function read(one: Typed, rest: ReadonlyArray<string>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  const loose: Array<string> = [];
  for (let n = 0; n < rest.length; n += 1) {
    const word = rest[n]!;
    if (word === "--") {
      loose.push(...rest.slice(n + 1));
      break;
    }
    if (!word.startsWith("--")) {
      loose.push(word);
      continue;
    }
    const [name = "", ...value] = word.slice(2).split("=");
    const flag = one.flags[name];
    if (flag === undefined) throw new Refused(`There is no --${name}.\n\n${usage(one)}`);
    if (flag[0] === "yes") input[name] = true;
    else {
      const given = value.length > 0 ? value.join("=") : rest[(n += 1)];
      if (given === undefined) throw new Refused(`--${name} needs a value: ${flag[0]}.`);
      input[name] = given;
    }
  }
  for (const [n, arg] of one.args.entries()) {
    const name = arg.replace(/\?$/, "");
    // The last takes all the words that are left, so a task needs no quotes.
    const value = n === one.args.length - 1 ? loose.splice(0).join(" ") : loose.shift();
    if (value !== undefined && value !== "") input[name] = value;
    else if (!arg.endsWith("?")) throw new Refused(`It needs <${name}>.\n\n${usage(one)}`);
  }
  if (loose.length > 0) throw new Refused(`It does not take "${loose.join(" ")}".`);
  return input;
}

/** Asks in the terminal, also when what is typed there comes through a pipe. Hidden: nothing is shown. */
async function askFor(question: string, hidden = false): Promise<string> {
  let handle: number;
  try {
    handle = NodeFS.openSync(NodeOS.platform() === "win32" ? "CONIN$" : "/dev/tty", "r");
  } catch (cause) {
    throw new Refused("Nobody can be asked here. Run it in a terminal.", { cause });
  }
  const input = new NodeTty.ReadStream(handle);
  process.stderr.write(question);
  const terminal = NodeReadlinePromises.createInterface({
    input,
    ...(hidden ? {} : { output: process.stderr }),
    terminal: true,
  });
  try {
    return (await terminal.question("")).trim();
  } finally {
    terminal.close();
    input.destroy();
    process.stderr.write("\n");
  }
}

/** What another program writes into this one. Windows PowerShell puts a mark before it, which is no word. */
const piped = (): string => NodeFS.readFileSync(0, "utf8").replace(/^\uFEFF/, "");

/** Whoever looks after the folder. Portal is started for it when nobody does. */
async function holder(): Promise<Holder> {
  const now = holderOf(folder);
  if (now !== null) return now;
  if (folder !== usualFolder())
    throw new Refused(`Nothing runs for ${folder}. Start it: ${NAME} serve --home ${folder}`);
  process.stderr.write("Starting Portal. It starts with this computer from now on.\n");
  portalOn(folder);
  const started = holderOf(folder);
  if (started === null)
    throw new Refused(`Portal started and does not say where. Look: ${NAME} log`);
  return started;
}

/** Prints what comes, and gives the exit code and anything that is still asked for. */
async function show(
  all: AsyncIterable<Told>,
): Promise<{ readonly exit: number; readonly wants: unknown }> {
  let exit = 0;
  let wants: unknown;
  for await (const one of all) {
    if ("json" in one) {
      wants = (one.json as { readonly wants?: unknown } | null)?.wants;
      if (json && wants === undefined) console.log(JSON.stringify(one.json, null, 2));
    } else if ("say" in one) {
      if (!json) console.log(visible(one.say));
    } else if ("note" in one) process.stderr.write(`${visible(one.note)}\n`);
    else if ("refused" in one) process.stderr.write(`${visible(one.refused)}\n`);
    else exit = one.exit;
  }
  return { exit, wants };
}

const stopped = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopped.abort());
// Whether an agent types this command stands only in its shell; it is read here once.
const env = process.env;
/** Whether an agent types this. It is not the person. */
const agent = env["CLAUDECODE"] !== undefined || env["CODEX_THREAD_ID"] !== undefined;

async function main(): Promise<number> {
  const [name, ...rest] = words;
  if (name === undefined || ["help", "--help", "-h"].includes(name)) {
    console.log(help());
    return 0;
  }
  if (name === "--version") {
    console.log(packageJson.version);
    return 0;
  }
  const command = COMMANDS.find((one) => one.name === name);
  if (command === undefined) throw new Refused(`There is no "${name}". ${NAME} --help shows all.`);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(usage(command));
    return 0;
  }
  const input = read(command, rest);
  switch (name) {
    case "serve":
      return serve();
    case "check":
      await check();
      return 0;
    case "here":
      writeHere(folder, hereFrom(piped()));
      return 0;
    case "log":
      console.log(logOf(folder));
      return 0;
    case "service":
      if (input["on-or-off"] === "on") portalOn(folder);
      else if (input["on-or-off"] === "off") portalOff(folder);
      else throw new Refused("Say on or off.");
      return 0;
    case "tailscale":
      return tailscale();
    case "knock": {
      const { folder: files, script } = input as {
        readonly folder: string;
        readonly script: string;
      };
      return knock(files, knockFrom(piped()), Number(script));
    }
    case "wish": {
      // Asked each minute from outside. It never starts anything.
      const now = holderOf(folder);
      if (now === null) throw new Refused("Portal does not run here now.");
      return (await show(ask(now, { do: "wish" }))).exit;
    }
  }
  const here = readHere(folder);
  const outside = here?.space === "sealed";
  // What concerns the computer itself is done by the script that set it up.
  if (["remove", "update", "space"].includes(name) && input["computer"] === undefined)
    throw new Refused(
      outside
        ? `This runs inside the sealed space. Type ${NAME} ${name} on the computer around it.`
        : `Use the script that set it up: sh portal.sh ${name}`,
    );
  if (input["invitation"] === "-") input["invitation"] = piped().trim();
  if (name === "take") input["joined"] = piped();
  if (name === "join" && input["invitation"] === undefined)
    input["invitation"] = await askFor("Paste the invitation. It is not shown: ", true);
  if (name === "signin" && input["token"] === true)
    input["text"] = await askFor("Paste the token. It is not shown: ", true);
  const at = await holder();
  const body = { ...input, do: name, folder: process.cwd(), agent };
  const { exit, wants } = await show(ask(at, body, stopped.signal));
  if (wants === "yes") {
    const answer = await askFor("Type yes to agree, or anything else to leave it: ");
    if (answer.toLowerCase() !== "yes") {
      process.stderr.write("Nothing was joined.\n");
      return 1;
    }
    return (await show(ask(at, { ...body, yes: true }, stopped.signal))).exit;
  }
  if (wants !== "code" && wants !== "key") return exit;
  const text = await askFor(
    wants === "key" ? "Paste the API key. It is not shown: " : "Paste the code that page shows: ",
    wants === "key",
  );
  return (await show(ask(at, { ...body, text }, stopped.signal))).exit;
}

async function serve(): Promise<number> {
  const files = import.meta.dirname;
  const installed = NodeFS.existsSync(NodePath.join(folder, "current"));
  let again = false;
  const input = {
    folder,
    files,
    version: packageJson.version,
    ...(linkPort === undefined ? {} : { linkPort: Number(linkPort) }),
    programs: installed ? new Programs(folder) : null,
    again: () => {
      again = true;
      stopped.abort();
    },
  };
  saysReadyOnce();
  await alone(input, stopped.signal);
  // Whoever starts it with the computer starts it again, on what is on disk now.
  return again ? 75 : 0;
}
/** The system waits for this one word. Portal also counts as started while Interfusion is there. */
function saysReadyOnce(): void {
  const log = console.log;
  console.log = (...said: ReadonlyArray<unknown>) => {
    log(...said);
    if (!/ready on|looks after/.test(String(said[0]))) return;
    console.log = log;
    saysReady();
  };
}

/** Puts Tailscale on this computer and shows the page to sign in at. Inside a space it ends at its walls. */
function tailscale(): number {
  if (NodeOS.platform() !== "linux")
    throw new Refused(
      "Get Tailscale from tailscale.com/download for this computer, and sign in to it.",
    );
  const did = (command: string, quiet: boolean) =>
    // The maker's own installer, which the person asked for by this command.
    NodeChildProcess.spawnSync("sh", ["-c", command], { stdio: quiet ? "ignore" : "inherit" })
      .status === 0;
  const sh = (command: string) => {
    if (!did(command, false)) throw new Refused("Tailscale is not on. What it said stands above.");
  };
  // What was not so before is written down first, so that `portal.sh remove` ends it again.
  const ours = [
    ...(did("command -v tailscale", true) ? [] : ["installed=ours"]),
    ...(did("tailscale status", true) ? [] : ["signed_in=ours"]),
  ];
  if (ours.length > 0) {
    NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    NodeFS.appendFileSync(NodePath.join(folder, "tailscale"), `${ours.join("\n")}\n`);
  }
  sh("command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh");
  // It prints the page, and the same as a picture for a phone.
  sh("sudo tailscale up --qr");
  return 0;
}

process.exitCode = await main().catch((error: unknown) => {
  if (!(error instanceof Refused)) throw error;
  process.stderr.write(`${visible(error.message)}\n`);
  return 1;
});
