/** What another computer of the person may do here beside its chats: run a command, move a file. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import { looksLikeSecret } from "../lib/contracts/secretNames.ts";

import { setUp } from "./copies.ts";
import { answerJson, type Asked, json } from "./link.ts";
import type { Machine } from "./machine.ts";
import { Refused } from "./refused.ts";

export interface RunThere {
  readonly command: string;
  readonly folder: string;
  /** Whether the person typed it. What is risky needs that. */
  readonly person: boolean;
}

export interface ReachedInput {
  /** The computer that asks. */
  readonly home: string;
  readonly machine: Machine;
  /** What its commands are given: the same as a command of an agent here. */
  readonly env: Readonly<Record<string, string>>;
}

/** A path as it is meant on this computer: from the person's own folder, unless it is whole. */
export const placeOf = (path: string, from = NodeOS.homedir()): string => {
  const whole = NodePath.resolve(from, path.replace(/^~(?=$|\/)/, NodeOS.homedir()));
  if (looksLikeSecret(whole))
    throw new Refused(`${path} is named like a secret, so it does not travel.`);
  return whole;
};

/** A file to send, opened so that what is read is what was looked at. */
export async function reading(file: string): Promise<NodeFS.ReadStream> {
  const handle = await NodeFSP.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    throw new Refused(error.code === "ENOENT" ? `There is no ${file}.` : error.message);
  });
  if ((await handle.stat()).isFile()) return handle.createReadStream();
  await handle.close();
  throw new Refused(`${file} is not a file. Send a folder as an archive.`);
}

/** Puts a file in place only once all of it is here. */
export async function writing(
  file: string,
  bytes: NodeJS.ReadableStream,
  replace: boolean,
): Promise<number> {
  if (!replace && NodeFS.existsSync(file))
    throw new Refused(`${file} is there already. Say --replace to write over it.`);
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  const part = `${file}.${NodeCrypto.randomBytes(4).toString("hex")}.part`;
  try {
    await NodeStreamPromises.pipeline(bytes, NodeFS.createWriteStream(part, { flags: "wx" }));
    const { size } = await NodeFSP.stat(part);
    await NodeFSP.rename(part, file);
    return size;
  } finally {
    await NodeFSP.rm(part, { force: true });
  }
}

/** Runs a command for another computer through the door here, and says what it says. */
async function run({ home, machine, env }: ReachedInput, asked: Asked): Promise<void> {
  const { command, folder, person } = await json<RunThere>(asked.stream);
  const { stream } = asked;
  const cwd = placeOf(folder);
  if (!NodeFS.existsSync(cwd)) throw new Refused(`There is no folder ${folder} there.`);
  const { hookSpecificOutput: plan } = machine.before(home, {
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: NodeCrypto.randomUUID(),
    cwd,
  }) as {
    readonly hookSpecificOutput?: {
      readonly permissionDecision?: string;
      readonly permissionDecisionReason?: string;
      readonly updatedInput?: { readonly command?: string };
    };
  };
  const no = plan?.permissionDecision;
  if (no === "deny" || (no === "ask" && !person))
    throw new Refused(plan?.permissionDecisionReason ?? "The person runs this one.");
  stream.respond({ ":status": 200 });
  const line = (body: unknown) => {
    if (!stream.closed && !stream.destroyed) stream.write(`${JSON.stringify(body)}\n`);
  };
  const job = setUp({
    command: plan?.updatedInput?.command ?? command,
    folder: cwd,
    env,
    said: (words) => line({ said: words }),
  });
  stream.once("close", job.stop);
  line({ exit: await job.ended });
  stream.end();
}

export async function reached(input: ReachedInput, asked: Asked): Promise<boolean> {
  const { method, path, query, stream } = asked;
  const named = query.get("path") ?? "";
  if (method === "POST" && path === "/run") await run(input, asked);
  else if (method === "PUT" && path === "/path") {
    const file = placeOf(named);
    const bytes = await writing(file, stream, query.get("replace") === "yes");
    answerJson(asked, { path: file, bytes });
  } else if (method === "GET" && path === "/path") {
    const bytes = await reading(placeOf(named));
    stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
    await NodeStreamPromises.pipeline(bytes, stream);
  } else return false;
  return true;
}
