/**
 * What every program the core starts is given: agents, their sign-in, short questions, terminals and
 * work for another computer. It decides whose sign-in to Claude and Codex they find, so that nobody
 * uses the person's by accident: a core gives its own, empty one unless whoever starts it says
 * otherwise, and then only on Interfusion's own data folder or that of the installed service.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ServerProviderAuthWay } from "../lib/contracts/providerAuthWay.ts";
import { isDataFolder } from "../lib/shared/dataFolder.ts";
import { vendorCliInstallDirectories } from "../lib/shared/vendorCliInstall.ts";

import type { AgentKind } from "./model.ts";
import { serviceHome } from "./service.ts";

/** `person`: the sign-in the person has on this computer, where `claude` and `codex` keep it. */
export type SignInWhose = "own" | "person";

/** Whose sign-in a start asks for, or the words of a refusal. */
export function signInAsked(
  asked: string | undefined,
  home: string,
): { readonly whose: SignInWhose } | { readonly no: string } {
  if (asked === undefined || asked === "own") return { whose: "own" };
  if (asked !== "person") return { no: `--sign-in is own or person, not ${asked}.` };
  return isDataFolder(home) || home === serviceHome()
    ? { whose: "person" }
    : {
        no: `Interfusion does not use your sign-in to Claude and Codex with ${home}: only with its own data folder, or that of the service on this computer. Leave out --sign-in person, and sign in there once if you need answers.`,
      };
}

/** What only means something to the program that started this one. */
const STARTER =
  /^(ELECTRON_\w+|NOTIFY_SOCKET|PORT|TMUX(_PANE)?|STY|WINDOW|ZELLIJ\w*|VITE_\w+|INTERFUSION_(HOME|LIVE_STATE|DOOR_\w+))$/;
const AGENTS = /^(ANTHROPIC_|CLAUDE|CODEX_|OPENAI_)/;
/** Where the person's sign-in is kept, when they moved it. */
const FOLDERS = /^(CLAUDE_CONFIG_DIR|ANTHROPIC_CONFIG_DIR|CODEX_HOME)$/;
/** An agent that runs a command says so. What else it leaves there is its own chat's, not the person's. */
const INSIDE_AN_AGENT = ["CLAUDECODE", "CODEX_THREAD_ID"];
/** Only for the program they were made for: a sign-in it renews itself, or an open file of its own. */
const NEVER = /^CLAUDE_CODE_(OAUTH_REFRESH_TOKEN|\w+_FILE_DESCRIPTOR)$/;

/**
 * The one list of accounts an agent takes from its environment before the one that is signed in.
 * `plan`: the person's own plan, used unless they say no. The others cost by use or go elsewhere, so
 * they need a yes. From code.claude.com/docs/en/authentication and
 * learn.chatgpt.com/docs/config-file/environment-variables.
 */
const ACCOUNTS: ReadonlyArray<{
  readonly agent: AgentKind;
  readonly name: RegExp;
  readonly way: ServerProviderAuthWay;
  readonly plan: boolean;
}> = [
  { agent: "claude", name: /^CLAUDE_CODE_OAUTH_TOKEN$/, way: "token", plan: true },
  { agent: "claude", name: /^(ANTHROPIC|CLAUDE_CODE)_API_KEY$/, way: "apiKey", plan: false },
  {
    agent: "claude",
    name: /^ANTHROPIC_(AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS)$/,
    way: "endpoint",
    plan: false,
  },
  {
    agent: "claude",
    name: /^(CLAUDE_CODE_USE_\w*(BEDROCK|VERTEX|FOUNDRY|MANTLE|AWS)|ANTHROPIC_(PROFILE|FEDERATION_RULE_ID|\w+_(KEY|TOKEN|BASE_URL)))$/,
    way: "cloud",
    plan: false,
  },
  { agent: "codex", name: /^CODEX_ACCESS_TOKEN$/, way: "token", plan: true },
  { agent: "codex", name: /^(CODEX|OPENAI)_(\w+_)?BASE_URL$/, way: "endpoint", plan: false },
  {
    agent: "codex",
    name: /^OPENAI_(FEDERATION_RULE_ID|IDENTITY_TOKEN_FILE)$/,
    way: "cloud",
    plan: false,
  },
  { agent: "codex", name: /^(CODEX|OPENAI)_(\w+_)?(KEY|TOKEN)$/, way: "apiKey", plan: false },
];
const accountOf = (name: string) => ACCOUNTS.find((one) => one.name.test(name));

/** An account that is set on this computer: its name, never what it holds. */
export interface FoundAccount {
  readonly name: string;
  readonly way: ServerProviderAuthWay;
  /** It is the person's own plan, and not paid for by use. */
  readonly plan: boolean;
  readonly used: boolean;
}
/** The person's yes or no to an account by its name. Without one, a plan is used and nothing else. */
export type Choices = Readonly<Record<AgentKind, Readonly<Record<string, boolean>>>>;

export class Environment {
  /** One object, so whoever holds it sees a change. */
  readonly env: Record<string, string> = {};
  /** This program's own as it was started, for the one that takes its place. */
  readonly started: Readonly<NodeJS.ProcessEnv> = { ...process.env };
  readonly #home: string;
  readonly #whose: SignInWhose;
  readonly #starter: RegExp | null;
  /** The accounts that were set here. They leave this program only through `env`. */
  readonly #held = new Map<string, string>();
  #choices: Choices = { claude: {}, codex: {} };

  /** `starter`: what else only means something to the program that started this one. */
  constructor(home: string, whose: SignInWhose, starter: RegExp | null = null) {
    this.#starter = starter;
    this.#home = home;
    this.#whose = whose;
    this.take();
  }

  /** Reads this program's own again, which has just changed or is read for the first time. */
  take(): void {
    const inside = INSIDE_AN_AGENT.some((name) => process.env[name] !== undefined);
    // From this program's own too, so that nothing it starts in another way finds them there.
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined || !AGENTS.test(name)) continue;
      const person = this.#whose === "person" && (!inside || FOLDERS.test(name));
      const account = accountOf(name) !== undefined;
      if (person && !account && !NEVER.test(name)) continue;
      if (person && account && value !== "") this.#held.set(name, value);
      delete process.env[name];
    }
    if (this.#whose === "own")
      for (const [name, folder] of [
        ["CLAUDE_CONFIG_DIR", "claude-home"],
        ["ANTHROPIC_CONFIG_DIR", "anthropic-home"],
        ["CODEX_HOME", "codex-home"],
      ] as const) {
        const own = NodePath.join(this.#home, folder);
        // Codex does not start when its folder is missing.
        NodeFS.mkdirSync(own, { recursive: true, mode: 0o700 });
        process.env[name] = own;
      }
    this.#give();
  }

  /** What the person said about the accounts set here. Answers whose changed. */
  choose(choices: Choices): ReadonlyArray<AgentKind> {
    const used = (kind: AgentKind) => JSON.stringify(this.found(kind));
    const was = { claude: used("claude"), codex: used("codex") };
    this.#choices = choices;
    const changed = (["claude", "codex"] as const).filter((kind) => used(kind) !== was[kind]);
    if (changed.length > 0) this.#give();
    return changed;
  }

  /** An account the person gave this computer in Interfusion, or null when it is taken away. */
  hold(name: string, text: string | null): void {
    if (text === null) this.#held.delete(name);
    else this.#held.set(name, text);
    this.#give();
  }

  /** The accounts for this agent that are set on this computer. */
  found(kind: AgentKind): ReadonlyArray<FoundAccount> {
    return [...this.#held.keys()].flatMap((name) => {
      const { agent, way, plan } = accountOf(name)!;
      return agent === kind ? [{ name, way, plan, used: this.#choices[kind][name] ?? plan }] : [];
    });
  }

  #give(): void {
    const { env } = this;
    for (const name of Object.keys(env)) delete env[name];
    for (const [name, value] of Object.entries(process.env))
      if (value !== undefined && !STARTER.test(name) && this.#starter?.test(name) !== true)
        env[name] = value;
    for (const { name, used } of [...this.found("claude"), ...this.found("codex")])
      if (used) env[name] = this.#held.get(name)!;
    env["PATH"] = [
      NodePath.join(this.#home, "bin"),
      env["PATH"],
      // Where the agents' own installers put them, which a program that already runs does not see.
      // These folders are fixed by the agents' makers.
      ...vendorCliInstallDirectories({
        platform: NodeOS.platform(),
        home: NodeOS.homedir(),
        env,
      }),
    ].join(NodePath.delimiter);
  }
}
