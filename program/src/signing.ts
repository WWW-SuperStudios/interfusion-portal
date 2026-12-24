/**
 * Signing in to Claude and Codex, and installing them. Each program does its own sign-in and keeps
 * its own account: Interfusion shows the link, passes on a code the person pasted, and asks the
 * program afterwards whether it is signed in. It never reads or keeps what they stored.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { vendorCliInstallCommand } from "../lib/shared/vendorCliInstall.ts";

import { CODEX_HELLO } from "./agents/about.ts";
import { LineProgram, signalAll } from "./agents/agent.ts";
import type { Agent } from "./model.ts";
import { Refused } from "./refused.ts";

export type SigningPhase =
  | "idle"
  | "starting"
  | "waiting"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled";
/** What the person does next. */
export type Step =
  | { readonly kind: "open"; readonly url: string; readonly paste: boolean }
  | { readonly kind: "code"; readonly url: string; readonly code: string }
  | { readonly kind: "key" };
export interface SignIn {
  readonly id: string | null;
  readonly phase: SigningPhase;
  readonly step: Step | null;
  readonly words: string | null;
}
export interface Install {
  readonly id: string | null;
  readonly phase: "idle" | "working" | "checking" | "succeeded" | "failed" | "cancelled";
  readonly words: string | null;
}
interface Flow {
  readonly id: string;
  readonly stop: () => void;
  /** Takes the code or key the person gave, once. */
  give: ((text: string) => void) | null;
}

export const WAYS = {
  claude: [
    ["claudeai", "Claude subscription", "Use a Claude plan."],
    ["console", "Anthropic Console", "Pay per use from a Console account."],
    ["sso", "Single sign-on", "Use your organization's sign-in."],
  ],
  codex: [
    ["chatgpt", "ChatGPT account", null],
    ["apiKey", "API key", null],
  ],
} as const;
const HOSTS = {
  claude: /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/,
  codex: /(?:^|\.)(?:openai\.com|chatgpt\.com)$/,
} as const;
const NAMES = { claude: "Claude", codex: "Codex" } as const;
const CODE = /^\S{1,4096}$/;

const IDLE: SignIn = { id: null, phase: "idle", step: null, words: null };
const NOTHING: Install = { id: null, phase: "idle", words: null };

/** A link the program gave, only when it leads to its maker's own pages. Home asks the same of a helper. */
export const linkOf = (kind: Agent["kind"], said: string): string | null => {
  const url = URL.parse(said.trim());
  return url?.protocol === "https:" && url.username === "" && HOSTS[kind].test(url.hostname)
    ? url.href
    : null;
};

export class Signing {
  readonly #agents: ReadonlyArray<Agent>;
  readonly #home: string;
  readonly #found: (instanceId: string) => ReadonlyArray<string>;
  readonly #look: (instanceId: string) => Promise<{ signedIn: boolean; here: boolean }>;
  readonly #signedIn: (instanceId: string) => void;
  readonly #listeners = new Set<() => void>();
  readonly #signIns = new Map<string, SignIn>();
  readonly #installs = new Map<string, Install>();
  readonly #flows = new Map<string, Flow>();
  readonly #installing = new Map<string, Flow>();

  constructor(input: {
    readonly agents: ReadonlyArray<Agent>;
    readonly home: string;
    /** The accounts set on this computer that the agent uses. They win over a sign-in. */
    readonly found: (instanceId: string) => ReadonlyArray<string>;
    /** Asks the program again: whether it is here, and whether somebody is signed in. */
    readonly look: (instanceId: string) => Promise<{ signedIn: boolean; here: boolean }>;
    /** Hears that somebody signed in here. */
    readonly signedIn: (instanceId: string) => void;
  }) {
    this.#agents = input.agents;
    this.#home = input.home;
    this.#found = input.found;
    this.#look = input.look;
    this.#signedIn = input.signedIn;
  }

  listen(heard: () => void): () => void {
    this.#listeners.add(heard);
    return () => void this.#listeners.delete(heard);
  }
  signIn(instanceId: string): SignIn {
    return this.#signIns.get(instanceId) ?? IDLE;
  }
  install(instanceId: string): Install {
    return this.#installs.get(instanceId) ?? NOTHING;
  }
  agent(instanceId: string): Agent {
    const found = this.#agents.find((one) => one.instanceId === instanceId);
    if (found === undefined) throw new Refused(`There is no agent ${instanceId} here.`);
    return found;
  }
  close(): void {
    for (const flow of [...this.#flows.values(), ...this.#installing.values()]) flow.stop();
  }

  #tell(instanceId: string, now: SignIn): void {
    this.#signIns.set(instanceId, now);
    for (const heard of this.#listeners) heard();
  }
  #tellInstall(instanceId: string, now: Install): void {
    this.#installs.set(instanceId, now);
    for (const heard of this.#listeners) heard();
  }

  /** An account set on the computer wins, so signing in or out would seem to work and change nothing. */
  #free(instanceId: string): void {
    const [name] = this.#found(instanceId);
    if (name !== undefined)
      throw new Refused(
        `${NAMES[this.agent(instanceId).kind]} uses ${name}, which is set on this computer and wins over a sign-in. Turn it off under Signing in first.`,
      );
  }

  /** Begins a sign-in. `near`: the person's browser is on this computer, so no code is needed. */
  start(instanceId: string, way: string | undefined, near: boolean): SignIn {
    const agent = this.agent(instanceId);
    const ways: ReadonlyArray<ReadonlyArray<string | null>> = WAYS[agent.kind];
    const chosen = way ?? ways[0]![0]!;
    if (!ways.some(([id]) => id === chosen))
      throw new Refused(`${NAMES[agent.kind]} has no sign-in ${chosen}.`);
    const running = this.#flows.get(instanceId);
    if (running !== undefined) return this.signIn(instanceId);
    this.#free(instanceId);
    const id = NodeCrypto.randomUUID();
    this.#tell(instanceId, { id, phase: "starting", step: null, words: null });
    const mine = () => this.#flows.get(instanceId)?.id === id;
    const report = {
      step: (step: Step, give: Flow["give"]) => {
        if (!mine()) return;
        this.#flows.get(instanceId)!.give = give;
        this.#tell(instanceId, { id, phase: "waiting", step, words: null });
      },
      /** The program is through. It alone knows whether that worked. */
      over: (fault: string | null) => {
        if (!mine()) return;
        this.#flows.delete(instanceId);
        this.#tell(instanceId, { id, phase: "verifying", step: null, words: null });
        this.#look(instanceId).then(
          ({ signedIn }) => {
            const worked = signedIn && fault === null;
            this.#tell(instanceId, {
              id,
              phase: worked ? "succeeded" : "failed",
              step: null,
              words: fault ?? (signedIn ? null : `${NAMES[agent.kind]} says nobody is signed in.`),
            });
            if (worked) this.#signedIn(instanceId);
          },
          (error: unknown) =>
            this.#tell(instanceId, {
              id,
              phase: "failed",
              step: null,
              words: (error as Error).message,
            }),
        );
      },
    };
    const begin = agent.kind === "claude" ? this.#claude : this.#codex;
    this.#flows.set(instanceId, { id, stop: begin(agent, chosen, near, report), give: null });
    return this.signIn(instanceId);
  }

  /**
   * Claude opens a browser by itself. A small script stands in for it and writes the link down, so
   * the app opens it where the person is. From another computer its code page is used instead.
   */
  readonly #claude = (agent: Agent, way: string, near: boolean, report: Report): (() => void) => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "interfusion-sign-in-"));
    const link = NodePath.join(folder, "link");
    const browser = NodePath.join(folder, "browser");
    const caught = near && NodeOS.type() !== "Windows_NT";
    if (caught)
      NodeFS.writeFileSync(
        browser,
        `#!/bin/sh\nprintf '%s' "$1" > '${link}.part' && mv '${link}.part' '${link}'\n`,
        { mode: 0o700 },
      );
    // Claude's own sign-in, which only waits for the person.
    const child = NodeChildProcess.spawn("claude", ["auth", "login", `--${way}`], {
      cwd: folder,
      env: { ...agent.env, BROWSER: caught ? browser : "true" },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const watcher = NodeFS.watch(folder, (_, name) => {
      if (name !== "link" || !NodeFS.existsSync(link)) return;
      const url = linkOf("claude", NodeFS.readFileSync(link, "utf8"));
      if (url !== null) report.step({ kind: "open", url, paste: false }, null);
    });
    NodeReadline.createInterface({ input: child.stdout }).on("line", (said) => {
      const url = caught ? null : linkOf("claude", said);
      if (url === null) return;
      report.step({ kind: "open", url, paste: true }, (code) => {
        if (!CODE.test(code)) throw new Refused("Paste the code the sign-in page shows.");
        child.stdin.write(`${code}\n`);
      });
    });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    let ended = false;
    const end = (fault: string | null) => {
      if (ended) return;
      ended = true;
      watcher.close();
      NodeFS.rmSync(folder, { recursive: true, force: true });
      report.over(fault);
    };
    child.on("error", () => end("Claude is not installed here."));
    child.on("close", (code) =>
      end(code === 0 ? null : "Claude did not finish the sign-in. Start again."),
    );
    return () => {
      if (child.pid !== undefined && !ended) signalAll(child.pid, "SIGTERM");
    };
  };

  readonly #codex = (agent: Agent, way: string, near: boolean, report: Report): (() => void) => {
    let login: string | null = null;
    const over = (fault: string | null) => {
      program.finish();
      report.over(fault);
    };
    const program = new LineProgram({
      command: "codex",
      args: ["app-server"],
      env: agent.env,
      folder: this.#home,
      line: (line) => {
        if (line["id"] === 1) {
          program.say({ method: "initialized" });
          const start = (params: object) =>
            program.say({ id: 2, method: "account/login/start", params });
          if (way === "apiKey")
            return report.step({ kind: "key" }, (apiKey) => {
              if (!CODE.test(apiKey)) throw new Refused("Enter an OpenAI API key.");
              start({ type: "apiKey", apiKey });
            });
          return start({ type: near ? "chatgpt" : "chatgptDeviceCode" });
        }
        if (line["id"] === 2) {
          // Its words are left out: they can hold what was sent.
          if (line["error"] !== undefined)
            return over(
              way === "apiKey"
                ? "Codex did not accept the key."
                : near
                  ? "Codex could not begin the sign-in. Try again."
                  : "Codex could not give a code. Turn on device code sign-in in ChatGPT's security settings.",
            );
          const said = line["result"] as Record<string, any>;
          login = (said["loginId"] as string | undefined) ?? null;
          if (said["type"] === "apiKey") return over(null);
          const url = linkOf("codex", String(said["authUrl"] ?? said["verificationUrl"]));
          if (url === null) return over("Codex gave a link that does not lead to ChatGPT.");
          report.step(
            said["userCode"] === undefined
              ? { kind: "open", url, paste: false }
              : { kind: "code", url, code: String(said["userCode"]).trim() },
            null,
          );
        }
        if (line["method"] === "account/login/completed" && line["params"].loginId === login)
          over(line["params"].success === true ? null : "Codex did not finish the sign-in.");
      },
      gone: (words) => report.over(/ENOENT/.test(words) ? "Codex is not installed here." : words),
    });
    program.say(CODEX_HELLO);
    return () => program.close();
  };

  /** Passes on the code or key the person gave. It goes to the program and nowhere else. */
  give(instanceId: string, id: string, text: string): SignIn {
    const flow = this.#flows.get(instanceId);
    if (flow?.id !== id || flow.give === null)
      throw new Refused("This sign-in no longer waits for that. Start again.");
    flow.give(text.trim());
    flow.give = null;
    const now = this.signIn(instanceId);
    this.#tell(instanceId, { ...now, phase: "verifying" });
    return this.signIn(instanceId);
  }

  cancel(instanceId: string, id: string): SignIn {
    const flow = this.#flows.get(instanceId);
    if (flow?.id !== id) return this.signIn(instanceId);
    this.#flows.delete(instanceId);
    flow.stop();
    this.#tell(instanceId, { id, phase: "cancelled", step: null, words: null });
    return this.signIn(instanceId);
  }

  async signOut(instanceId: string): Promise<SignIn> {
    this.#free(instanceId);
    const { kind, env } = this.agent(instanceId);
    const args = kind === "claude" ? ["auth", "logout"] : ["logout"];
    const { code } = await this.#ran(kind, args, env).done;
    await this.#look(instanceId);
    if (code !== 0) throw new Refused(`${NAMES[kind]} could not sign out.`);
    this.#tell(instanceId, IDLE);
    return this.signIn(instanceId);
  }

  /** Runs the maker's own install command, the one the screen shows. */
  startInstall(instanceId: string): Install {
    const { kind, env } = this.agent(instanceId);
    if (this.#installing.has(instanceId)) return this.install(instanceId);
    const id = NodeCrypto.randomUUID();
    const windows = NodeOS.type() === "Windows_NT";
    const command = vendorCliInstallCommand(
      kind === "claude" ? "claudeAgent" : "codex",
      windows ? "windows" : "darwin",
    );
    const { done, stop } = windows
      ? this.#ran("powershell", ["-NoProfile", "-Command", command], env)
      : this.#ran("/bin/sh", ["-c", command], env);
    this.#installing.set(instanceId, { id, stop, give: null });
    this.#tellInstall(instanceId, { id, phase: "working", words: null });
    const over = (now: Omit<Install, "id">) => this.#tellInstall(instanceId, { id, ...now });
    void done.then(async ({ code, said }) => {
      if (this.#installing.get(instanceId)?.id !== id) return;
      over({ phase: "checking", words: null });
      const { here } = await this.#look(instanceId);
      this.#installing.delete(instanceId);
      const words = said.trim().split("\n").at(-1) ?? "";
      over(
        code === 0 && here
          ? { phase: "succeeded", words: null }
          : { phase: "failed", words: `${NAMES[kind]} was not installed. ${words}`.trim() },
      );
    });
    return this.install(instanceId);
  }

  cancelInstall(instanceId: string, id: string): Install {
    const flow = this.#installing.get(instanceId);
    if (flow?.id !== id) return this.install(instanceId);
    this.#installing.delete(instanceId);
    flow.stop();
    this.#tellInstall(instanceId, { id, phase: "cancelled", words: null });
    return this.install(instanceId);
  }

  #ran(command: string, args: ReadonlyArray<string>, env: Agent["env"]) {
    // A short command of the agent's maker that the person started from a button.
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: this.#home,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let said = "";
    const hear = (text: string) => {
      said = (said + text).slice(-2_000);
    };
    child.stdout.setEncoding("utf8").on("data", hear);
    child.stderr.setEncoding("utf8").on("data", hear);
    const done = new Promise<{ readonly code: number | null; readonly said: string }>((resolve) => {
      child.on("error", (error) => resolve({ code: null, said: error.message }));
      child.on("close", (code) => resolve({ code, said }));
    });
    const stop = () => {
      if (child.pid !== undefined && child.exitCode === null) signalAll(child.pid, "SIGTERM");
    };
    return { done, stop };
  }
}
interface Report {
  readonly step: (step: Step, give: Flow["give"]) => void;
  readonly over: (fault: string | null) => void;
}
