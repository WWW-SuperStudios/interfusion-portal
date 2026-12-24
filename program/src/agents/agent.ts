/**
 * What the core needs from an agent's own program, whichever it is. A driver starts that program,
 * speaks its language, and reports in these words. It keeps no chat and writes nothing down.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import type { Before } from "../machine.ts";
import type { Access, Answer, EndReason, ItemBody, ItemState, Job, Maker } from "../model.ts";
import type { Tokens } from "../tokens.ts";
import type { LimitsHeard } from "./limits.ts";

/** `Omit` over each member, so a kind keeps its own fields. */
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** The core names the question; the driver only knows the agent's key for it. */
export type AgentItem = Without<Exclude<ItemBody, { readonly kind: "person" }>, "askId">;

export type AgentEvent =
  /** The agent's own name for this chat. */
  | { readonly type: "session"; readonly native: string }
  /** It began working by itself, after a job it had left running. */
  | { readonly type: "began" }
  /** A step, whole. The same key again replaces it. */
  | {
      readonly type: "item";
      readonly key: string;
      readonly under: string | null;
      readonly state: ItemState;
      readonly body: AgentItem;
    }
  /** More of a text or an output that is still being written. */
  | {
      readonly type: "more";
      readonly key: string;
      readonly under: string | null;
      readonly kind: "words" | "thought" | "output";
      readonly text: string;
    }
  /** Everything it has running beside the answer, whenever that changes. */
  | { readonly type: "jobs"; readonly jobs: ReadonlyArray<Job> }
  /** The question behind an `approve` or `ask` item no longer waits for an answer. */
  | { readonly type: "ask-gone"; readonly key: string }
  | {
      readonly type: "ended";
      readonly how: "done" | "stopped" | "failed";
      readonly reason: EndReason;
      readonly words: string;
      /** The agent's own name for this place in the chat, when it can go on from here later. */
      readonly at: string | null;
    }
  /** The program itself is gone. */
  | { readonly type: "exit"; readonly words: string }
  /** How much of the plan is used, said in passing. */
  | { readonly type: "limits"; readonly said: LimitsHeard }
  /** Tokens it used since the last time it said so, helpers of its own included. */
  | { readonly type: "used"; readonly model: string; readonly tokens: Tokens }
  /** How much it holds in mind now, and how much it can, once it says so. */
  | { readonly type: "full"; readonly used: number; readonly window: number | null }
  /** What the person may want to say next, as the agent guesses it. Never kept. */
  | { readonly type: "guess"; readonly words: string }
  /** What it and its commands took of the other computer since the last time. */
  | {
      readonly type: "spent";
      readonly seconds: number;
      /** Left out by a computer with an older version. */
      readonly peakMb?: number;
      readonly writtenMb?: number;
    }
  /** Its commands wait at the door of the other computer and nothing of it runs, or no longer. */
  | { readonly type: "queued"; readonly waits: boolean }
  /** Interfusion started again on the computer it ran on. It goes on from where it was. */
  | { readonly type: "cut-off" };

export interface StartInput {
  readonly folder: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maker: Maker;
  readonly access: Access;
  /** Picks up this chat of the agent's own, or starts a new one. */
  readonly native: string | null;
  /** Leaves that chat as it is and goes on in a new one that knows what it knew at this place. */
  readonly at: string | null;
  /** A folder outside the project it may read, for what people attach. */
  readonly files: string;
  /** Asked before each command it runs. What it answers is the agent's own hook answer. */
  readonly before: (event: Before) => unknown;
  readonly tools: Tools;
  /** From another computer each event has a number, so none is missed or counted twice. */
  readonly heard: (event: AgentEvent, n?: number) => void;
}

/** Interfusion's own tools for one chat. The key names the chat, so no agent can speak for another. */
export interface Tools {
  readonly url: string;
  readonly key: string;
  /** What they are for. Codex does not read it from the tools themselves. */
  readonly guide: string;
  readonly given: Given;
}
/** What the person's settings give an agent beside that, or keep from it. */
export interface Given {
  /** Names of the person's tool servers. Each is reached beside Interfusion's own tools. */
  readonly servers: ReadonlyArray<string>;
  /** Names of skills that are off. */
  readonly skillsOff: ReadonlyArray<string>;
  /** Whether it guesses the person's next message after an answer. */
  readonly guesses: boolean;
}
/** The key goes through the environment: a command line can be read by every program here. */
export const TOOLS_KEY = "INTERFUSION_CHAT_KEY";
/** What a chat's program needs to speak for its chat, from its tools and from its shell alike. */
export const speaks = ({ url, key }: Pick<Tools, "url" | "key">): Record<string, string> => ({
  [TOOLS_KEY]: key,
  INTERFUSION_CORE: new URL(url).origin,
});

/** One chat's live program. */
export interface AgentSession {
  /** Whether it can go on with these. If not, the chat is closed and picked up again with them. */
  fits(maker: Maker, access: Access): boolean;
  /** Starts an answer, or adds these words to the one being written. */
  send(input: {
    /** The message's own, so that asking twice sends it once. */
    readonly id: string;
    readonly text: string;
    readonly images: ReadonlyArray<{ readonly path: string; readonly type: string }>;
    readonly maker: Maker;
    readonly access: Access;
  }): Promise<void>;
  /** Asks it to stop the answer. `ended` follows. */
  stop(): Promise<void>;
  /** `key` is the item's. */
  answer(key: string, answer: Answer): void;
  /** Whether nothing is running in it, so ending it loses nothing. */
  idle(): Promise<boolean>;
  /** Sends this chat and its log to the agent's maker. Answers with their name for it. */
  feedback?(words: string | null): Promise<string>;
  /** The program and all it started are one group under this number. */
  readonly pid: number | undefined;
  /** Ends the program and everything it started. */
  close(): void;
  /** Only for one on another computer: it goes on there, and is picked up again later. */
  leave?(): void;
}

/** A fault an agent's program reported, in its own words. */
export class AgentFault extends Error {
  override readonly name = "AgentFault";
}

const KEPT_ERROR_BYTES = 4_000;
/** How long a program that should end may take before it is killed. */
// Claude may take 25 s to renew its sign-in; killed while it does, it signs the person out everywhere.
const LAST_MS = 25_000;

export interface LineProgramInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly folder: string;
  readonly env: Readonly<Record<string, string>>;
  readonly line: (message: Record<string, any>) => void;
  readonly gone: (words: string) => void;
}

/** An agent program that speaks one JSON message a line, in both directions. */
export class LineProgram {
  readonly #child: NodeChildProcess.ChildProcessWithoutNullStreams;
  /** Resolves when it is gone, however it ended. */
  readonly ended: Promise<void>;
  #errors = "";
  #closed = false;

  constructor(input: LineProgramInput) {
    // Its own process group, so closing it also ends what it started.
    // An agent's program lives as long as its chat; the door admits the jobs it runs.
    this.#child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.folder,
      env: input.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let gone = false;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    const end = (words: string) => {
      if (gone) return;
      gone = true;
      resolve();
      input.gone(words);
    };
    this.#child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.#errors = (this.#errors + text).slice(-KEPT_ERROR_BYTES);
    });
    // A write to a program that just ended reports itself through `close` below.
    this.#child.stdin.on("error", () => {});
    this.#child.on("error", (error) => end(`${input.command} could not start: ${error.message}`));
    const lines = NodeReadline.createInterface({ input: this.#child.stdout });
    lines.on("line", (line) => {
      if (line.trim() === "") return;
      let message: Record<string, any>;
      try {
        message = JSON.parse(line) as Record<string, any>;
      } catch {
        // Not a message: a program's own print. Kept with its errors, shown if it dies.
        this.#errors = `${this.#errors}${line}\n`.slice(-KEPT_ERROR_BYTES);
        return;
      }
      try {
        input.line(message);
      } catch (error) {
        // Going on after a message nobody understood would show a chat that is not what happened.
        this.close();
        end(`${input.command} sent something Interfusion cannot read: ${(error as Error).message}`);
      }
    });
    this.#child.on("close", (code, signal) =>
      end(
        this.#closed
          ? ""
          : this.#errors.trim() || `${input.command} ended (${signal ?? `code ${code}`}).`,
      ),
    );
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  say(message: unknown): void {
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** It answered all it was asked. Nothing more comes in, so it ends by itself once it is ready to. */
  finish(): void {
    const { pid } = this.#child;
    this.#child.stdin.end();
    // What it started and left behind has nobody to answer any more.
    this.#child.once("exit", () => signalAll(pid!, "SIGTERM"));
    const late = setTimeout(() => this.close(), LAST_MS);
    void this.ended.then(() => clearTimeout(late));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const { pid } = this.#child;
    if (pid === undefined || this.#child.exitCode !== null || this.#child.signalCode !== null)
      return;
    signalAll(pid, "SIGTERM");
    // The last resort for one that ignores being asked; a normal end clears it.
    const kill = setTimeout(() => signalAll(pid, "SIGKILL"), LAST_MS);
    this.#child.once("exit", () => clearTimeout(kill));
  }
}

/**
 * Signals a program and what it started. One that ended a moment ago needs no signal: the system
 * then knows no such group (ESRCH), or on a Mac one that only holds ended programs (EPERM).
 */
export function signalAll(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(-pid, name);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

/** Lines added and removed in a unified patch. */
export function countPatch(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk) continue;
    else if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

const LIMIT =
  /usage limit|rate limit|limit (?:has been )?reached|hit your .*limit|out of .*credits/i;
const SIGNED_OUT =
  /not logged in|please run .*login|unauthori[sz]ed|authenticat|sign in again|login (?:has )?(?:expired|not accepted)|oauth token|usable credential|invalid api key|\b401\b/i;
/** Another program of this computer renews the same sign-in now. Nobody is signed out. */
const RENEWING = /another Claude Code process is refreshing it/i;
const OFFLINE =
  /ENOTFOUND|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|getaddrinfo|network|connection (?:error|failed)|fetch failed/i;

/** Why an answer failed, from the words of a program that gives no code for it. */
export const reasonOf = (words: string): EndReason =>
  RENEWING.test(words)
    ? "renewing"
    : LIMIT.test(words)
      ? "limit"
      : SIGNED_OUT.test(words)
        ? "signed-out"
        : OFFLINE.test(words)
          ? "no-internet"
          : "unknown";

const MINUTE = 60_000;
/** When to try again, as the program put it: "try again in 30 seconds", or in a minute. */
export const againIn = (words: string): number => {
  const [, count, unit] =
    /\b(?:retry|try again) in (?:about )?(\d+)\s*(s|sec|seconds?|m|min|minutes?)\b/i.exec(words) ??
    [];
  if (count === undefined) return MINUTE;
  return Number(count) * (unit!.toLowerCase().startsWith("s") ? 1_000 : MINUTE);
};
