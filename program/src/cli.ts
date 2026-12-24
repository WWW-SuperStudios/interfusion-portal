#!/usr/bin/env node
/**
 * `interfusion <thing> <verb>`: everything the app can do, from a shell. It holds no list of
 * commands. The running core says what it can do and what each takes, so the two never disagree, and
 * this starts without loading any of it. A chat's shell speaks for that chat; any other for you.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DATA_FOLDERS } from "../lib/shared/dataFolder.ts";

import { type Described, type Field, flagOf, has, line, usage } from "./commandWords.ts";
import { Keys } from "./keys.ts";
import { visible } from "./visible.ts";

type Json = Readonly<Record<string, unknown>>;
/** What was typed cannot be done, in words for whoever typed it. */
class Wrong extends Error {}
/** Nobody is there to do it: Interfusion does not run, or closed before it answered. */
class Away extends Wrong {}

// Often enough that nobody takes a wait for a hung command.
const SAY_EVERY_MS = 30_000;
/** What is being waited for, once the core said it. */
let waitsFor = "";
/** One request. Without a limit of its own, since a wait may take as long as the work does. */
const asked = (url: string, token: string, body: unknown, over?: AbortSignal) =>
  new Promise<{ readonly status: number; readonly text: string }>((resolve, reject) => {
    const request = NodeHttp.request(
      url,
      {
        method: body === undefined ? "GET" : "POST",
        ...(over === undefined ? {} : { signal: over }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-interfusion-folder": encodeURIComponent(process.cwd()),
          // The command of the door this runs in, which waits as long as this does.
          ...(env["INTERFUSION_DOOR_JOB"]
            ? { "x-interfusion-job": env["INTERFUSION_DOOR_JOB"] }
            : {}),
          ...Object.fromEntries(
            Object.entries(by).flatMap(([name, value]) =>
              value === undefined ? [] : [[`x-interfusion-${name}`, value]],
            ),
          ),
        },
      },
      (answer) => {
        let text = "";
        answer.setEncoding("utf8").on("data", (part: string) => (text += part));
        answer.on("end", () => resolve({ status: answer.statusCode ?? 0, text }));
        answer.on("error", reject);
      },
    );
    request.on("error", reject);
    // Someone may have to answer first. Whoever reads along sees that it is no hung command.
    const still = () => {
      if (over === undefined) process.stderr.write(`Still waiting. ${waitsFor}`.trimEnd() + "\n");
    };
    const wait = setInterval(still, SAY_EVERY_MS);
    request.on("close", () => clearInterval(wait));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });

/**
 * Asks again each time Interfusion starts, which is when it writes down where it is. So a wait goes
 * on over a restart, and one that begins in the middle of it holds until the app is there.
 */
async function through<A>(file: string, work: () => Promise<A>): Promise<A> {
  let started = () => {};
  const watch = NodeFS.watch(NodePath.dirname(file), (_, name) => {
    if (name === NodePath.basename(file)) started();
  });
  try {
    for (;;) {
      const again = new Promise<void>((resolve) => (started = resolve));
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof Away)) throw error;
        process.stderr.write(`${error.message} This goes on once it runs again.\n`);
        await again;
      }
    }
  } finally {
    watch.close();
  }
}

// A command says what its shell is, and this is the one place where it reads that.
const env = process.env;
/** An agent outside Interfusion and its conversation, by what its program leaves here. */
let by: { readonly agent?: string; readonly session?: string | undefined } = env["CLAUDECODE"]
  ? { agent: "claude", session: env["CLAUDE_CODE_SESSION_ID"] }
  : env["CODEX_THREAD_ID"]
    ? { agent: "codex", session: env["CODEX_THREAD_ID"] }
    : {};

const typed = (field: Field, text: string): unknown => {
  if (field.clears && text === "none") return null;
  const said = text === "-" ? NodeFS.readFileSync(0, "utf8").replace(/\n$/, "") : text;
  if (has(field, "string")) return said;
  if ((has(field, "integer") || has(field, "number")) && /^-?\d+(\.\d+)?$/.test(said))
    return Number(said);
  if (has(field, "boolean") && /^(true|false)$/.test(said)) return said === "true";
  if (has(field, "object") || has(field, "array"))
    try {
      return JSON.parse(said);
    } catch {
      return said;
    }
  return said;
};

/** What was typed after the verb, as the operation takes it. */
function read(command: Described, words: ReadonlyArray<string>): Record<string, unknown> {
  const { fields, args } = command;
  const input: Record<string, unknown> = {};
  const loose: Array<string> = [];
  const put = (field: Field, text: string) => {
    if (has(field, "array") && !text.startsWith("["))
      input[field.name] = [...((input[field.name] as Array<string> | undefined) ?? []), text];
    else input[field.name] = typed(field, text);
  };
  for (let n = 0; n < words.length; n += 1) {
    const word = words[n]!;
    if (word === "--") {
      loose.push(...words.slice(n + 1));
      break;
    }
    if (!word.startsWith("--")) {
      loose.push(word);
      continue;
    }
    const at = word.indexOf("=");
    const flag = at === -1 ? word : word.slice(0, at);
    const field = fields.find(({ name }) => flagOf(name) === flag);
    if (field === undefined)
      throw new Wrong(
        `There is no ${flag}. It takes: ${fields.map(({ name }) => flagOf(name)).join(" ")}.`,
      );
    if (at !== -1) put(field, word.slice(at + 1));
    else if (has(field, "boolean") && !/^(true|false)$/.test(words[n + 1] ?? ""))
      input[field.name] = true;
    else {
      n += 1;
      if (words[n] === undefined) throw new Wrong(`${flag} needs a value.`);
      put(field, words[n]!);
    }
  }
  const places = args.filter((name) => input[name] === undefined);
  for (const [n, name] of places.entries()) {
    const field = fields.find((one) => one.name === name)!;
    // The last place takes all the words that are left, so a message needs no quotes.
    const rest = n === places.length - 1 ? loose.splice(0) : loose.splice(0, 1);
    if (rest.length === 0) continue;
    if (has(field, "array")) input[name] = rest;
    else put(field, rest.join(" "));
  }
  if (loose.length > 0) throw new Wrong(`It does not take "${loose.join(" ")}".`);
  const missing = fields.filter(
    ({ name, required }) => required && input[name] === undefined && name !== "revision",
  );
  if (missing.length > 0)
    throw new Wrong(
      `It needs ${missing.map(({ name }) => (args.includes(name) ? `<${name}>` : flagOf(name))).join(" and ")}.\n\n${usage(command)}`,
    );
  return input;
}

const plain = (value: unknown): string =>
  value === null || value === undefined
    ? ""
    : Array.isArray(value) && value.every((one) => typeof one !== "object")
      ? value.join(", ")
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);

/** Of each thing in an answer only these fields, and nothing of what has not even the first. */
function picked(answer: unknown, shows: ReadonlyArray<string>): unknown {
  if (Array.isArray(answer))
    return answer.map((one) => picked(one, shows)).filter((one) => one !== undefined);
  if (typeof answer !== "object" || answer === null) return undefined;
  const one = answer as Json;
  if (shows.slice(0, 1).some((name) => name in one))
    return Object.fromEntries(shows.flatMap((name) => (name in one ? [[name, one[name]]] : [])));
  const inner = Object.entries(one).flatMap(([name, value]) => {
    const kept = name === "more" ? value : picked(value, shows);
    return kept === undefined || (Array.isArray(kept) && kept.length === 0) ? [] : [[name, kept]];
  });
  return inner.length === 0 ? undefined : Object.fromEntries(inner);
}

/** What stands in an answer may come from another computer. */
const say = (text: string): void => console.log(visible(text));

/** Things under each other, their fields in columns. What is long stands below its line. */
function table(rows: ReadonlyArray<Json>, under: string): void {
  const names = [...new Set(rows.flatMap((one) => Object.keys(one)))].filter((name) =>
    rows.some((one) => one[name] !== null && one[name] !== undefined && one[name] !== ""),
  );
  const cell = (one: Json, name: string) =>
    typeof one[name] === "boolean" ? (one[name] ? name : "") : plain(one[name]);
  const long = names.filter((name) =>
    rows.some((one) => cell(one, name).length > 80 || cell(one, name).includes("\n")),
  );
  const short = names.filter((name) => !long.includes(name));
  const wide = short.map((name) =>
    Math.max(name.length, ...rows.map((one) => cell(one, name).length)),
  );
  const said = (cells: ReadonlyArray<string>) =>
    say(`${under}${cells.map((one, n) => one.padEnd(wide[n]!)).join("  ")}`.trimEnd());
  said(short);
  for (const one of rows) {
    said(short.map((name) => cell(one, name)));
    for (const name of long)
      if (cell(one, name) !== "") say(cell(one, name).replaceAll(/^/gm, `${under}  `));
  }
}

/** An answer as a person reads it: lists in columns, everything else by its name. */
function print(answer: unknown, under = ""): void {
  if (Array.isArray(answer)) {
    const rows = answer.filter((one): one is Json => typeof one === "object" && one !== null);
    if (rows.length === answer.length) return table(rows, under);
    return say(answer.map((one) => `${under}${plain(one)}`).join("\n"));
  }
  if (typeof answer !== "object" || answer === null) return say(`${under}${plain(answer)}`);
  const fields = Object.entries(answer).filter(
    ([name, value]) =>
      value !== null &&
      value !== "" &&
      !(Array.isArray(value) && value.length === 0) &&
      !(name === "more" && value === false),
  );
  if (fields.length === 0) return say(`${under}Nothing.`);
  const things = fields.filter(([name]) => name !== "more");
  for (const [name, value] of fields) {
    if (name === "more") say(`${under}There is more. Ask with a higher --limit.`);
    else if (typeof value === "object") {
      if (things.length > 1) say(`${under}${name}:`);
      print(value, things.length > 1 ? `${under}  ` : under);
    } else if (String(value).includes("\n"))
      say(`${under}${name}:\n${String(value).replaceAll(/^/gm, `${under}  `)}`);
    else say(`${under}${name}: ${plain(value)}`);
  }
}

async function main(given: ReadonlyArray<string>): Promise<void> {
  const words = [...given];
  const taken = (flag: string) => {
    const at = words.indexOf(flag);
    return at === -1 ? undefined : words.splice(at, 2)[1];
  };
  const home =
    taken("--home") ??
    env["INTERFUSION_HOME"] ??
    NodePath.join(NodeOS.homedir(), DATA_FOLDERS.service);
  const json = words.includes("--json") && words.splice(words.indexOf("--json"), 1).length > 0;
  const asks = words.some((word) => word === "--help" || word === "-h") || words.length < 2;

  const file = NodePath.join(home, "address");
  const found = () => {
    const [address, token] = [env["INTERFUSION_CORE"], env["INTERFUSION_CHAT_KEY"]];
    if (address !== undefined && token !== undefined) return { address, token };
    if (!NodeFS.existsSync(file)) throw new Wrong(`Interfusion has not run with ${home} yet.`);
    return {
      address: NodeFS.readFileSync(file, "utf8").trim(),
      token: new Keys(NodePath.join(home, "key")).make("use").token,
    };
  };
  const call = async (body?: unknown, over?: AbortSignal) => {
    const { address, token } = found();
    const answer = await asked(`${address}/api/ops`, token, body, over).catch((error: unknown) => {
      throw new Away(`Interfusion does not run: nothing answers at ${address}.`, { cause: error });
    });
    if (answer.status === 401) throw new Wrong("Interfusion does not know this key.");
    if (answer.status === 503) throw new Away("Interfusion is closing.");
    const said = JSON.parse(answer.text) as any;
    if (answer.status === 409) throw new Wrong(said.refused);
    if (answer.status !== 200)
      throw new Wrong(`Something broke in Interfusion, and its log says where: ${said.broke}`);
    return said;
  };
  const run = async (id: string, input: unknown) => (await call({ id, input })).output;

  const said = words.filter((word) => word !== "--help" && word !== "-h");
  const [group, verb] = said;
  if (group === "worker" && verb === "hook" && !asks) {
    // Without the app no worker of this computer runs, so there is nothing to forget.
    if (!NodeFS.existsSync(file)) return;
    return unheard(said[2], home, call);
  }
  // Nothing to watch means it never ran with this folder, which asking says at once.
  const waits = verb === "wait" && !asks && NodeFS.existsSync(file);
  const all = (await (waits ? through(file, call) : call())) as ReadonlyArray<Described>;
  const named = all.find(({ id }) => id === `${group}.${verb}`);
  const now = all.find(({ was }) => was.includes(`${group} ${verb}`));
  // What follows is then no verb but what it takes.
  const alone =
    verb === undefined || now !== undefined
      ? undefined
      : all.find((one) => one.bare && one.id.startsWith(`${group}.`));
  const command = named ?? alone;
  if (command === undefined || asks) {
    if (command !== undefined) return console.log(usage(command));
    const of = all.filter(
      ({ id, may }) => may && (group === undefined || id.startsWith(`${group}.`)),
    );
    if (now !== undefined)
      throw new Wrong(`\`${group} ${verb}\` has another name now.\n\n${usage(now)}`);
    if (of.length === 0 || (verb !== undefined && !asks))
      throw new Wrong(
        `There is no "${[group, verb].filter(Boolean).join(" ")}". Run interfusion --help for all of them.`,
      );
    const wide = Math.max(...of.map((one) => line(one).length));
    for (const one of of) console.log(`${line(one).padEnd(wide)}  ${one.summary}`);
    return;
  }
  const input = read(command, said.slice(command === named ? 2 : 1));
  const takes = (name: string) => command.fields.some((one) => one.name === name);
  const reader = all.find(({ id }) => id === command.reads);
  if (takes("revision") && input["revision"] === undefined && reader !== undefined) {
    // What names the thing to change is what the reader takes too.
    const same = reader.fields.flatMap(({ name }) => (name in input ? [[name, input[name]]] : []));
    const shown = await run(reader.id, Object.fromEntries(same));
    input["revision"] = (shown.item ?? shown).revision;
  }
  if (command.env !== null) input[command.env] = env;
  const done = new AbortController();
  if (command.tells !== null) {
    input["key"] ??= NodeCrypto.randomUUID();
    void follow(command.tells, input["key"], (one) => call(one, done.signal)).catch((error) => {
      // The answer itself says what went wrong, if anything did.
      if (!done.signal.aborted) process.stderr.write(`${(error as Error).message}\n`);
    });
  }
  const answer = await (
    command.id.endsWith(".wait")
      ? through(file, () => run(command.id, input))
      : run(command.id, input)
  ).finally(() => done.abort());
  if (json) console.log(JSON.stringify(answer, null, 2));
  else print(command.shows === null ? answer : (picked(answer, command.shows) ?? {}));
  if (command.exits !== null) process.exitCode = answer[command.exits] ?? 1;
}

/**
 * The Stop hook of an agent outside: its event comes in, and its chat goes on once when workers of
 * it run and nothing listens. The hook names the chat; what the shell it runs in says may be older.
 */
async function unheard(
  agent: string | undefined,
  home: string,
  call: (body: unknown) => Promise<any>,
): Promise<void> {
  const event = JSON.parse(NodeFS.readFileSync(0, "utf8")) as {
    readonly session_id: string;
    readonly stop_hook_active?: boolean;
  };
  // It was sent on for this already. Again and again would never let it end.
  if (event.stop_hook_active === true) return;
  by = { ...(agent === undefined ? {} : { agent }), session: event.session_id };
  const answer = await call({ id: "worker.hook", input: { agent } }).catch((error: unknown) => {
    if (error instanceof Away) return null;
    throw error;
  });
  if (answer === null || answer.output.say === null) return;
  const own = NodePath.join(home, "bin", "interfusion");
  const command = NodeFS.existsSync(own) ? `"${own}"` : "interfusion";
  const reason = `${answer.output.say} Run this in the background: ${command} worker wait`;
  console.log(JSON.stringify({ decision: "block", reason }));
}

/** Shows what something that takes long says about itself, as it comes. */
async function follow(id: string, landing: unknown, call: (body: unknown) => Promise<any>) {
  for (let seen = 0; ;) {
    const { output } = await call({ id, input: { landing, seen } });
    for (const said of output.said) process.stderr.write(`${said}\n`);
    waitsFor = output.waitsFor;
    if (output.over) return;
    seen = output.seen;
  }
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  if (!(error instanceof Wrong)) throw error;
  console.error(visible(error.message));
  process.exitCode = 1;
});
