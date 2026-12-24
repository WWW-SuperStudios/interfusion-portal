/**
 * What Claude and Codex can do on this computer, asked of the programs themselves: their models,
 * effort levels and whether somebody is signed in. So nothing here is a list that goes stale.
 */
import * as NodeChildProcess from "node:child_process";

import type { ServerProviderAuthWay } from "../../lib/contracts/providerAuthWay.ts";

import type { AgentKind } from "../model.ts";
import { doorArgs, hookRuns } from "./codexDoor.ts";
import { AgentFault, LineProgram, type LineProgramInput } from "./agent.ts";
import { claudeLimits, codexLimits, type Redeemed, unread, type UsageLimits } from "./limits.ts";

export interface AgentModel {
  readonly id: string;
  readonly name: string;
  readonly usual: boolean;
  readonly efforts: ReadonlyArray<string>;
  readonly usualEffort: string | null;
  readonly tiers: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}
export interface AgentAbout {
  readonly version: string | null;
  readonly signedIn: boolean;
  readonly plan: string | null;
  /** What it uses: an account with its plan, a key that is paid by use, or a cloud of somebody else. */
  readonly way: ServerProviderAuthWay | null;
  readonly models: ReadonlyArray<AgentModel>;
  readonly commands: ReadonlyArray<{ readonly name: string; readonly about: string }>;
}

/** What a program answers: about itself at once, and its limits a few seconds later. */
export interface Asked {
  readonly about: Promise<AgentAbout>;
  readonly limits: Promise<UsageLimits>;
}
type Program = Pick<LineProgramInput, "command" | "args" | "env" | "folder">;

/** What waits for an answer of a program, such as every start of a worker, waits no longer than this. */
// It answers in seconds, also on a busy computer long before; one that hangs never says so.
const ANSWER_MS = 300_000;

/** Asks a program, which ends by itself once it answered everything: it may be renewing its sign-in. */
function ask<A extends Record<string, unknown>>(
  input: Program,
  parts: ReadonlyArray<keyof A>,
  first: (program: LineProgram) => void,
  heard: (
    line: Record<string, any>,
    said: <K extends keyof A>(part: K, answer: A[K]) => void,
    program: LineProgram,
  ) => void,
): { readonly [K in keyof A]: Promise<A[K]> } {
  const open = new Map(parts.map((part) => [part, Promise.withResolvers<unknown>()]));
  const answers = Object.fromEntries([...open].map(([part, { promise }]) => [part, promise]));
  const late = setTimeout(() => {
    none(new AgentFault(`${input.command} did not answer within ${ANSWER_MS / 60_000} minutes.`));
    program.finish();
  }, ANSWER_MS);
  late.unref();
  const none = (fault: unknown) => {
    clearTimeout(late);
    for (const { reject } of open.values()) reject(fault);
    open.clear();
  };
  const program = new LineProgram({
    ...input,
    line: (line) => {
      if (open.size === 0) return;
      try {
        heard(
          line,
          (part, answer) => {
            open.get(part)?.resolve(answer);
            open.delete(part);
          },
          program,
        );
      } catch (error) {
        none(
          error instanceof AgentFault
            ? error
            : new AgentFault(
                `${input.command} sent something Interfusion cannot read: ${(error as Error).message}`,
              ),
        );
      }
      if (open.size > 0) return;
      clearTimeout(late);
      program.finish();
    },
    gone: (words) => none(new AgentFault(words === "" ? `${input.command} said nothing.` : words)),
  });
  first(program);
  return answers as { readonly [K in keyof A]: Promise<A[K]> };
}

type Where = { readonly env: Readonly<Record<string, string>>; readonly folder: string };

const PARTS = ["about", "limits"] as const;
type Parts = { about: AgentAbout; limits: UsageLimits };

/** Claude's own words for what it signs in with, in the order it picks one. */
function claudeWay(account: Record<string, any> | undefined): ServerProviderAuthWay | null {
  if (account === undefined) return null;
  const { apiProvider, apiKeySource, tokenSource, email, subscriptionType } = account;
  if (apiProvider === "gateway") return "endpoint";
  if (apiProvider !== undefined && apiProvider !== "firstParty") return "cloud";
  if (apiKeySource !== undefined && apiKeySource !== "none") return "apiKey";
  if (tokenSource === "ANTHROPIC_AUTH_TOKEN") return "endpoint";
  if (tokenSource === "CLAUDE_CODE_OAUTH_TOKEN") return "token";
  // A signed-out Claude names an account too, one whose token comes from nowhere.
  return tokenSource === "none" && email === undefined && subscriptionType === undefined
    ? null
    : "account";
}

/** The first day a sign-in to Claude may end, or null when Claude does not say. */
export const claudeEnds = (where: Where): Promise<string | null> =>
  new Promise((ok) => {
    // A short command of Claude's own that reads what it knows and ends.
    NodeChildProcess.execFile(
      "claude",
      ["auth", "status", "--text"],
      { env: where.env, cwd: where.folder },
      // An older Claude does not know the option, and one that nobody is signed in to has no day.
      (_, said) => ok(/^\s*Sign-in ends:.*?(\d{4}-\d{2}-\d{2})/m.exec(said)?.[1] ?? null),
    );
  });

const aboutClaude = (where: Where): Asked =>
  ask<Parts>(
    {
      ...where,
      command: "claude",
      args: ["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose"],
    },
    PARTS,
    (program) => {
      program.say({
        type: "control_request",
        request_id: "about",
        request: { subtype: "initialize", hooks: null },
      });
      program.say({
        type: "control_request",
        request_id: "limits",
        request: { subtype: "get_usage" },
      });
    },
    (line, tell) => {
      if (line["type"] !== "control_response") return;
      if (line["response"]?.request_id === "limits") {
        const { response, error } = line["response"];
        return tell("limits", response == null ? unread(String(error)) : claudeLimits(response));
      }
      const said = line["response"]?.response as Record<string, any> | undefined;
      if (said === undefined) throw new AgentFault(String(line["response"]?.error));
      const models = said["models"] as ReadonlyArray<Record<string, any>>;
      const usual = models.find((model) => model["value"] === "default")?.["resolvedModel"];
      const way = claudeWay(said["account"]);
      tell("about", {
        version: (said["claude_code_version"] as string | undefined) ?? null,
        signedIn: way !== null,
        way,
        plan: (said["account"]?.subscriptionType as string | undefined) ?? null,
        models: models
          .filter((model) => model["value"] !== "default")
          .map((model) => ({
            id: String(model["resolvedModel"] ?? model["value"]),
            name: String(model["description"]).split(" · ")[0]!,
            usual: model["resolvedModel"] === usual,
            efforts: (model["supportedEffortLevels"] as ReadonlyArray<string> | undefined) ?? [],
            usualEffort: null,
            tiers: [],
          })),
        commands: (said["commands"] as ReadonlyArray<Record<string, any>>).map((command) => ({
          name: String(command["name"]),
          about: String(command["description"] ?? ""),
        })),
      });
    },
  );

export const CODEX_HELLO = {
  id: 1,
  method: "initialize",
  params: {
    clientInfo: { name: "interfusion", title: "Interfusion", version: "0.0.1" },
    capabilities: { experimentalApi: true },
  },
};

const CODEX_WAY: Readonly<Record<string, ServerProviderAuthWay>> = {
  chatgpt: "account",
  apiKey: "apiKey",
  amazonBedrock: "cloud",
};

const aboutCodex = (where: Where): Asked => {
  let account: Record<string, any> | undefined;
  let models: ReadonlyArray<Record<string, any>> | undefined;
  let version: string | null = null;
  let hooks = false;
  return ask<Parts>(
    { ...where, command: "codex", args: [...doorArgs(), "app-server"] },
    PARTS,
    (program) => program.say(CODEX_HELLO),
    (line, tell, program) => {
      // An account that pays per use has no limits, and Codex says so with an error.
      if (line["id"] === 5)
        return tell(
          "limits",
          line["error"] === undefined
            ? codexLimits(line["result"])
            : unread(String(line["error"].message)),
        );
      if (line["error"] !== undefined) throw new AgentFault(String(line["error"].message));
      if (line["id"] === 1) {
        version = /\/(\d[\w.-]*)/.exec(String(line["result"].userAgent))?.[1] ?? null;
        program.say({ method: "initialized" });
        program.say({ id: 2, method: "model/list", params: {} });
        program.say({ id: 3, method: "account/read", params: {} });
        // So a Codex that names the door's hook otherwise is known before a chat needs it.
        program.say({ id: 4, method: "hooks/list", params: { cwds: [where.folder] } });
        program.say({ id: 5, method: "account/rateLimits/read", params: null });
      }
      if (line["id"] === 2) models = line["result"].data;
      if (line["id"] === 3) account = line["result"];
      if (line["id"] === 4) hooks = (hookRuns(line["result"]), true);
      if (models === undefined || account === undefined || !hooks) return;
      tell("about", {
        version,
        signedIn: account["account"] !== null || account["requiresOpenaiAuth"] === false,
        way: CODEX_WAY[String(account["account"]?.type)] ?? null,
        plan: (account["account"]?.planType as string | undefined) ?? null,
        models: models
          .filter((model) => model["hidden"] !== true)
          .map((model) => ({
            id: String(model["model"]),
            name: String(model["displayName"]),
            usual: model["isDefault"] === true,
            efforts: (model["supportedReasoningEfforts"] as ReadonlyArray<Record<string, any>>).map(
              (effort) => String(effort["reasoningEffort"]),
            ),
            usualEffort: String(model["defaultReasoningEffort"]),
            tiers: ((model["serviceTiers"] ?? []) as ReadonlyArray<Record<string, any>>).map(
              (tier) => ({ id: String(tier["id"]), name: String(tier["name"]) }),
            ),
          })),
        commands: [],
      });
    },
  );
};

export const about = (kind: AgentKind, where: Where): Asked =>
  kind === "claude" ? aboutClaude(where) : aboutCodex(where);

/** Uses one reset a person has saved up. The same key again never uses a second one. */
export const redeem = (where: Where, key: string, credit: string | null): Promise<Redeemed> =>
  ask<{ outcome: Redeemed }>(
    { ...where, command: "codex", args: ["app-server"] },
    ["outcome"],
    (program) => program.say(CODEX_HELLO),
    (line, tell, program) => {
      if (line["error"] !== undefined) throw new AgentFault(String(line["error"].message));
      if (line["id"] === 1) {
        program.say({ method: "initialized" });
        program.say({
          id: 2,
          method: "account/rateLimitResetCredit/consume",
          params: { idempotencyKey: key, ...(credit === null ? {} : { creditId: credit }) },
        });
      }
      if (line["id"] === 2) tell("outcome", line["result"].outcome as Redeemed);
    },
  ).outcome;
