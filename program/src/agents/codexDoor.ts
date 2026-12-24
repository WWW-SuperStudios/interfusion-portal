/**
 * The way from Codex's shell to the door. Codex lets a command through when a hook fails in any way
 * but one, so the hook itself refuses whatever it gets no answer for, and a chat does not start
 * until Codex says that it runs this hook and trusts it.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Before } from "../machine.ts";
import { AgentFault } from "./agent.ts";

const ENV = "INTERFUSION_CODEX_DOOR";
const COMMAND = `test -n "$${ENV}" && reply=$(curl -qfsS --max-time 590 --unix-socket "$${ENV}" --noproxy "*" --data-binary @- http://localhost/hook) && test -n "$reply" && printf "%s" "$reply" || { echo "Interfusion Codex run door failed" >&2; exit 2; }`;
const KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";
const MATCHER = "^(Bash|shell|shell_command|exec_command|apply_patch)$";
const MOST_BYTES = 1_048_576;

/** What Codex calls this hook. It says so itself; this is what it said when this was written. */
let trusted = "sha256:49297e2e62b198c6b834725fbeb032fa53cfed15c2f985f223fd15eb01529439";

/** Turns the hook on for this program alone. Nothing of it is written to the person's settings. */
export const doorArgs = (): ReadonlyArray<string> => [
  "-cfeatures.hooks=true",
  `-chooks.PreToolUse=[{matcher="${MATCHER}",hooks=[{type="command",command=${JSON.stringify(COMMAND)}}]}]`,
  `-chooks.state={"${KEY}"={trusted_hash="${trusted}"}}`,
];

/** Whether Codex runs this hook. A new Codex may name it otherwise: that name is used from then on. */
export function hookRuns(answer: Record<string, any>): boolean {
  const lists = answer["data"] as ReadonlyArray<Record<string, any>>;
  const hook = lists
    .flatMap((one) => one["hooks"] as ReadonlyArray<Record<string, any>>)
    .find((one) => one["key"] === KEY && one["source"] === "sessionFlags");
  if (hook === undefined || hook["command"] !== COMMAND) return false;
  trusted = String(hook["currentHash"]);
  return hook["enabled"] === true && hook["async"] !== true && hook["trustStatus"] === "trusted";
}

const codexHome = (env: Readonly<Record<string, string>>) =>
  env["CODEX_HOME"] ?? NodePath.join(env["HOME"] ?? NodeOS.homedir(), ".codex");

interface Verdict {
  readonly hookSpecificOutput?: {
    readonly permissionDecision?: string;
    readonly permissionDecisionReason?: string;
    readonly updatedInput?: Readonly<Record<string, unknown>>;
  };
}

/** A folder only this person can read, for sockets. Node takes a socket away when it is closed. */
async function sockets(): Promise<string> {
  // A socket's name may have about a hundred letters, which the core's own folder could pass.
  const { uid } = NodeOS.userInfo();
  const folder = NodePath.join(NodeOS.tmpdir(), `interfusion-${uid}`);
  await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
  const found = await NodeFSP.lstat(folder);
  if (!found.isDirectory() || (uid >= 0 && (found.uid !== uid || (found.mode & 0o077) !== 0)))
    throw new AgentFault(`${folder} belongs to somebody else, so Codex cannot ask the door there.`);
  return folder;
}

export interface CodexDoor {
  readonly env: Readonly<Record<string, string>>;
  readonly close: () => void;
}

export function openDoor(input: {
  readonly env: Readonly<Record<string, string>>;
  readonly before: (event: Before) => unknown;
  /** Hears the command as the agent wrote it. */
  readonly wrote: (id: string, command: string) => void;
  /** Asks the person, and says whether they agreed. */
  readonly ask: (id: string, command: string, why: string) => Promise<boolean>;
}): { readonly door: CodexDoor; readonly open: Promise<void> } {
  const decide = async (body: string): Promise<unknown> => {
    const event = JSON.parse(body) as Record<string, any>;
    const given = event["tool_input"] as Readonly<Record<string, unknown>>;
    const from = { cwd: String(event["cwd"]), codex_home: codexHome(input.env) };
    if (event["tool_name"] === "apply_patch") {
      const { command: patch } = given;
      if (typeof patch !== "string") throw new Error("Codex did not say which files it changes.");
      const { hookSpecificOutput: about } = input.before({
        tool_name: "apply_patch",
        tool_input: { patch },
        tool_use_id: String(event["tool_use_id"]),
        ...from,
      }) as Verdict;
      if (about?.permissionDecision === "deny") throw new Error(about.permissionDecisionReason);
      return {};
    }
    const value = given["command"] ?? given["cmd"];
    const command = Array.isArray(value) ? value.join(" ") : value;
    if (typeof command !== "string" || command.trim() === "")
      throw new Error("Codex named no command it can run.");
    const id = String(event["tool_use_id"]);
    input.wrote(id, command);
    const { hookSpecificOutput: said } = input.before({
      tool_name: String(event["tool_name"]),
      tool_input: given,
      tool_use_id: id,
      ...from,
    }) as Verdict;
    if (said === undefined) return {};
    const why = said.permissionDecisionReason ?? "";
    if (said.permissionDecision === "deny") throw new Error(why);
    if (said.permissionDecision === "ask") {
      if (!(await input.ask(id, command, why))) throw new Error("The person said no.");
      return {};
    }
    // Codex takes a changed command only together with a yes to it.
    return { hookSpecificOutput: { ...said, permissionDecision: "allow" } };
  };
  const answer = async (request: NodeHttp.IncomingMessage): Promise<unknown> => {
    const parts: Array<Buffer> = [];
    let bytes = 0;
    for await (const part of request) {
      bytes += (part as Buffer).length;
      if (bytes > MOST_BYTES) throw new Error("The command is too long.");
      parts.push(part as Buffer);
    }
    return decide(Buffer.concat(parts).toString("utf8"));
  };
  const server = NodeHttp.createServer((request, response) => {
    void answer(request)
      .catch((error: unknown) => ({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `The door refused it: ${(error as Error).message}`,
        },
      }))
      .then((said) => response.end(JSON.stringify(said)));
  });
  const name = NodeCrypto.randomBytes(6).toString("hex");
  const open = sockets().then(
    (folder) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(NodePath.join(folder, name), resolve);
      }),
  );
  const { uid } = NodeOS.userInfo();
  return {
    open,
    door: {
      env: { [ENV]: NodePath.join(NodeOS.tmpdir(), `interfusion-${uid}`, name) },
      close: () => {
        server.closeAllConnections();
        server.close();
      },
    },
  };
}
