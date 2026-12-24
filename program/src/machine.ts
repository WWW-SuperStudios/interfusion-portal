/**
 * This computer's room: what it has free, what runs on it and what waits. The door
 * (`MachineDoor`) measures and decides; this starts it, asks it about every command an
 * agent wants to run, and knows which chat each command belongs to.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { decodeDoorSettings, type DoorSettings } from "../lib/contracts/doorSettings.ts";
import {
  DoorFault,
  type Finding,
  type JobRecord,
  jobRecord,
  MachineDoor,
  repoNameOf,
  type Room,
  startLong,
  startsAgent,
  stopJob,
  type Taken,
} from "../lib/machine/index.ts";
import { riskyStep } from "../lib/shared/riskyStep.ts";

import { listeners } from "./listeners.ts";
import { setupRefusal } from "./setupGuard.ts";
import { homesOf } from "./homes.ts";
import { Refused } from "./refused.ts";

/** A command an agent is about to run, as its program describes it. */
export interface Before {
  readonly tool_name: string;
  readonly tool_input: Readonly<Record<string, unknown>>;
  readonly tool_use_id: string;
  readonly cwd: string;
  /** The conversation, as its program names it. */
  readonly session_id?: string;
  /** Set when Codex asks: the folder its own rules are in. */
  readonly codex_home?: string;
  /** Where this Claude keeps its own files, when that is not the usual place. */
  readonly claude_home?: string;
}

/** What the person set for the door. Whoever starts it says where that is kept. */
export interface DoorChoices {
  readonly now: Partial<DoorSettings>;
  /** Hears that something was set anew. */
  readonly listen: (heard: () => void) => unknown;
}

/** Core seconds. Told in steps a person would notice, because each step is written to the chat. */
const HALF_A_MINUTE = 30;
/** What is less than such a step is told after so long, so short work is not left at nothing. */
const MINUTE = 60_000;

/** The command in what an agent's shell tool was given, or nothing for another tool. */
const wordsOf = (given: unknown): string => {
  const { command, cmd } = (given ?? {}) as Readonly<Record<string, unknown>>;
  const words = command ?? cmd;
  return Array.isArray(words) ? words.join(" ") : typeof words === "string" ? words : "";
};

const say = (permissionDecision: "ask" | "deny", permissionDecisionReason: string) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason },
});

/** Why the door ended a job, for a person. */
const ENDS: Readonly<Record<string, string>> = {
  "door stop": "Somebody stopped it.",
  deadline: "It reached the time it was given.",
  no_progress: "It hung: nothing in it did anything any more.",
  memory: "It needed more memory than there was.",
};

/** What the door says no to is an answer. Anything else is a fault. */
const answered = async <A>(work: () => Promise<A> | A): Promise<A> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DoorFault && error.code === "usage")
      throw new Refused(error.message.replace(/^door: /, ""));
    throw error;
  }
};

/** What a chat took of this computer: processor time, and the most memory it held at once. */
export interface Spent {
  readonly seconds: number;
  readonly peakMb: number;
  readonly writtenMb: number;
}
/** One reading of this computer, with what each took since the one before. */
export interface Reading {
  readonly at: number;
  readonly room: Room;
  /** By chat, by session outside, or by null for a command nobody claims. */
  readonly took: ReadonlyMap<string | null, Spent & { readonly waits: boolean }>;
  /** Commands that ended since the last reading. */
  readonly ran: number;
}

interface Words {
  readonly write: (part: Buffer | string) => void;
}
interface Runner {
  readonly run: (
    asked: {
      readonly opts: Readonly<Record<string, string>>;
      readonly cmd: ReadonlyArray<string>;
    },
    context: {
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly signal: AbortSignal;
      readonly stdin: "ignore";
      readonly stdout: Words;
      readonly stderr: Words;
    },
  ) => Promise<number>;
}

export class Machine {
  readonly #door: MachineDoor;
  readonly #settings: DoorChoices;
  readonly #listeners = new Set<() => void>();
  /** Who asked for a job, until the door has it on record. */
  readonly #askers = new Map<string, string>();
  /** Seconds of each running job that were told already. */
  readonly #counted = new Map<string, number>();
  readonly #samplers = new Set<() => void>();
  readonly #readers = new Set<(reading: Reading) => void>();
  readonly #spenders = new Set<(chatId: string, spent: Spent) => void>();
  /** What was measured and not yet told, by chat. */
  readonly #owed = new Map<string, Spent & { readonly since: number }>();
  /** The same since the last reading, for the history of this computer. */
  #took = new Map<string | null, Spent>();
  #ran = 0;
  #readAt = 0;
  /** The commands of each chat that wait and that run, and who hears when only waiting is left. */
  readonly #commands = new Map<string, { readonly wait: Set<string>; readonly run: Set<string> }>();
  readonly #queuers = new Set<(chatId: string, waits: boolean) => void>();
  #shown = "";
  #diskLow = false;

  private constructor(door: MachineDoor, settings: DoorChoices) {
    this.#door = door;
    this.#settings = settings;
  }

  /** A door that cannot start stops the core: without it nothing holds what agents run. */
  static async start(input: {
    readonly home: string;
    readonly settings: DoorChoices;
    /** What agents are given, which says where Claude keeps the person's rules. */
    readonly env: Readonly<Record<string, string>>;
    readonly fault: (words: string, cause: unknown) => void;
    /** What an agent outside Interfusion is called whose own hook asks here. Null: nobody knows it. */
    readonly outside?: (agent: string, session: string) => string;
  }) {
    const home = NodePath.join(input.home, "machine-door");
    const door = new MachineDoor({
      home,
      settings: decodeDoorSettings(input.settings.now),
      claudeConfigDir: homesOf(input.env).claude,
    });
    const machine = new Machine(door, input.settings);
    door.onRecord = (record) => {
      if (record.ended_at !== null) {
        machine.#count(record);
        machine.#counted.delete(record.id);
        if (record.started_at !== null) machine.#ran += 1;
      }
      machine.#queue(record);
      machine.#tell();
    };
    door.onTaken = (taken) => machine.#agents(taken);
    door.onRoom = () => machine.#measured();
    door.onJam = (words) => input.fault("The machine door held a command too long", words);
    door.onUnread = (words) =>
      input.fault("What this computer has free cannot be read, so commands wait", words);
    door.serving = async () => (await listeners(machine.room.platform)).map(({ pid }) => pid);
    door.ownerOf = (job, { chat, agent, session }) => {
      const owner = machine.#askers.get(job) ?? null;
      machine.#askers.delete(job);
      if (owner !== null) return owner;
      return chat ?? (agent && session ? (input.outside?.(agent, session) ?? null) : null);
    };
    await door.start();
    // Runners left by the last core find this one here.
    const pointer = NodePath.join(home, "s", "server");
    NodeFS.writeFileSync(`${pointer}.tmp`, door.socketPath);
    NodeFS.renameSync(`${pointer}.tmp`, pointer);
    let given = JSON.stringify(decodeDoorSettings(input.settings.now));
    input.settings.listen(() => {
      const next = decodeDoorSettings(input.settings.now);
      if (JSON.stringify(next) === given) return;
      given = JSON.stringify(next);
      door.reload(next);
      machine.#tell();
    });
    return machine;
  }

  /** Nobody is let in any more. What runs goes on, and is found again by the next one. */
  close(): void {
    this.#door.close();
  }

  get room(): Room {
    return this.#door.room();
  }

  /** What to say of a disk that is nearly full. It is said until there is a little more than enough. */
  get diskLow(): string | null {
    if (!this.#diskLow) return null;
    const { free_mb: free, pressure } = this.room.disk;
    return `The disk of this computer is nearly full: ${gb(free)} GB is free, and commands that write wait until ${gb(pressure.max)} GB is. Take away what nobody needs, such as old builds and copies, or ask the person.`;
  }

  /** What costs time here again and again in the repository of this folder, the costliest first. */
  costs(folder: string): ReadonlyArray<Finding> {
    const repo = repoNameOf(folder);
    if (repo === null) return [];
    return this.#door.recurringNow().filter((one) => one.repo === repo);
  }

  /** The program that asked the door for the job this group of programs is. */
  askerOf(group: number): number | null {
    return this.room.jobs.find(({ pgid }) => pgid === group)?.runner_pid ?? null;
  }

  /** Whether something the door runs or lets wait was started in this folder. */
  worksIn(folder: string): boolean {
    const under = `${folder}${NodePath.sep}`;
    return this.room.jobs.some(({ cwd }) => cwd === folder || cwd.startsWith(under));
  }

  /** Stops a job. The one that waits for it hears why it ended. */
  stop(job: string): void {
    this.#door.stop(job);
  }

  /** The program an agent's hook outside Interfusion runs. It answers also when the core is down. */
  get hook(): { readonly runner: string; readonly home: string } {
    return { runner: this.#door.runnerPath, home: this.#door.home };
  }

  /** What is known of one job now. */
  job(id: string): JobRecord | null {
    return this.#door.job(id);
  }

  /** The same once it has ended, or never when whoever asked is `gone`. */
  ended(id: string, gone?: AbortSignal): Promise<JobRecord | null> {
    return answered(() => jobRecord(this.#door.socketPath, id, true, gone));
  }

  /** Ends a job, also one this core did not let in. */
  end(id: string): Promise<void> {
    return answered(() => stopJob(this.#door.socketPath, id));
  }

  /** Starts a command that says itself how long it may take, for an agent or for nobody. */
  long(input: {
    readonly command: string;
    readonly folder: string;
    readonly reason: string;
    readonly seconds: number;
    readonly env?: Readonly<Record<string, string>> | undefined;
    /** The chat or the session outside that asks. */
    readonly owner: string | null;
  }): Promise<{ readonly job: string; readonly log: string }> {
    const { command, folder: cwd, reason, seconds, env, owner } = input;
    const { socketPath: socket, home } = this.#door;
    let id = "";
    return answered(() =>
      startLong({
        socket,
        home,
        command,
        cwd,
        reason,
        seconds,
        ...(env === undefined ? {} : { env }),
        named: (job) => {
          id = job;
          if (owner !== null) this.#askers.set(job, owner);
        },
      }),
    ).catch((error: unknown) => {
      this.#askers.delete(id);
      throw error;
    });
  }

  /** Runs one command as a job of its own, waits for room as long as it takes, and gives its exit code. */
  async run(input: {
    readonly job: string;
    /** For the person's shell, or a program with what it is given, which no shell reads. */
    readonly command: string | ReadonlyArray<string>;
    /** What its past runs are remembered by, for a command that is written differently each time. */
    readonly as?: string;
    readonly folder: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stop: AbortSignal;
    readonly out: (part: Buffer | string) => void;
    readonly error: (part: Buffer | string) => void;
  }): Promise<number> {
    const { run } = (await import(NodeURL.pathToFileURL(this.#door.runnerPath).href)) as Runner;
    return run(
      {
        opts: {
          "--socket": this.#door.socketPath,
          "--job": input.job,
          "--wait": "room",
          ...(input.as === undefined ? {} : { "--as": input.as }),
        },
        cmd:
          typeof input.command === "string" ? this.#door.shellArgs(input.command) : input.command,
      },
      {
        cwd: input.folder,
        env: input.env,
        signal: input.stop,
        stdin: "ignore",
        stdout: { write: input.out },
        stderr: { write: input.error },
      },
    );
  }

  /** Hears what a chat takes, also while it runs: its agent, all that started, and its commands. */
  spent(heard: (chatId: string, spent: Spent) => void): void {
    this.#spenders.add(heard);
  }

  /** Hears every reading of this computer that worked, and who took what since the last. */
  reads(heard: (reading: Reading) => void): void {
    this.#readers.add(heard);
  }

  /** For so long a reading counts as now. */
  get staleMs(): number {
    return this.#door.config.stale_ms;
  }

  /** Tells what is still owed. Called once, before this core ends. */
  settle(): void {
    for (const chatId of this.#owed.keys()) this.#tellSpent(chatId);
  }

  /** Hears when all a chat has at the door waits, and when something of it goes on. */
  queued(heard: (chatId: string, waits: boolean) => void): void {
    this.#queuers.add(heard);
  }

  /** Hears every new reading of memory, a few a minute. */
  sampled(heard: () => void): void {
    this.#samplers.add(heard);
  }

  /** Follows this program and all it starts for a chat, until what comes back is called. */
  watch(group: number, chatId: string | null): () => void {
    return this.#door.watch(group, chatId ?? APP);
  }

  /** Memory an agent and what it started use now, without its commands, which the door counts. */
  usedBy(group: number): number | null {
    return this.#door.usedBy(group);
  }

  /** Commands no agent runs, each on its own. One goes on when the core ends, and is found again. */
  readonly jobs = {
    start: async (input: {
      readonly command: string;
      readonly folder: string;
      readonly reason: string;
      readonly seconds: number;
    }): Promise<string> => {
      return (await this.long({ ...input, owner: null })).job;
    },
    ended: async (job: string) => {
      const record = await jobRecord(this.#door.socketPath, job, true);
      if (record === null) throw new Error("Nothing is known of this job any more.");
      const { exit, stop_reason: why, tail, cpu_s, ended_at: at } = record;
      return {
        exit,
        at,
        why: why && (ENDS[why] ?? why),
        said: (tail ?? []).join("\n"),
        cpu: cpu_s ?? 0,
      };
    },
    stop: (job: string) => this.stop(job),
  };

  /** A command in this job asked something here. It only waits until what comes back is called. */
  asking(job: string | undefined): () => void {
    return job === undefined ? () => {} : this.#door.asking(job);
  }

  /** What happens to a command or an edit before it is made: a question to the person, a no, or nothing. */
  before(_chatId: string, event: Before): unknown {
    const no = setupRefusal(this.#settings.now.doorSetupRefusal ?? null, event);
    if (no !== null) return say("deny", no);
    const words = wordsOf(event.tool_input);
    if (startsAgent(event.cwd, words))
      return say(
        "ask",
        "It starts an agent by hand, which nobody leads. `interfusion worker start` starts one that is led.",
      );
    const why = riskyStep(words);
    return why === null ? (this.#door.refusal(event) ?? {}) : say("ask", why);
  }

  listen(heard: () => void): () => void {
    this.#listeners.add(heard);
    return () => void this.#listeners.delete(heard);
  }

  #tell(): void {
    for (const heard of this.#listeners) heard();
  }

  /** Where a job of a chat stands. */
  #queue({ id, owner, state, blocker, ended_at }: JobRecord): void {
    if (owner === undefined) return;
    const of = this.#commands.get(owner) ?? { wait: new Set<string>(), run: new Set<string>() };
    const waited = of.wait.size > 0 && of.run.size === 0;
    of.wait.delete(id);
    of.run.delete(id);
    if (ended_at === null) {
      const waits = state === "queued" && blocker !== null;
      (waits ? of.wait : of.run).add(id);
    }
    if (of.wait.size + of.run.size === 0) this.#commands.delete(owner);
    else this.#commands.set(owner, of);
    const waits = of.wait.size > 0 && of.run.size === 0;
    if (waits !== waited) for (const heard of this.#queuers) heard(owner, waits);
  }

  /** Counts what a command took since the last time. The door measures its commands itself. */
  #count({ id, owner, cpu_s }: JobRecord): void {
    const seconds = (cpu_s ?? 0) - (this.#counted.get(id) ?? 0);
    if (seconds <= 0) return;
    this.#counted.set(id, cpu_s!);
    this.#add(owner ?? null, { seconds, peakMb: 0, writtenMb: 0 });
  }

  /** Counts what agents and all they started took, without the time of the door's own commands. */
  #agents(taken: ReadonlyMap<string, Taken>): void {
    for (const [who, { seconds, mb, writtenMb }] of taken)
      this.#add(who, { seconds, peakMb: mb, writtenMb: writtenMb ?? 0 });
  }

  #add(who: string | null, more: Spent): void {
    this.#took.set(who, both(this.#took.get(who), more));
    if (who === null || who === APP) return;
    const owed = this.#owed.get(who);
    this.#owed.set(who, { ...both(owed, more), since: owed?.since ?? Date.now() });
  }

  #tellSpent(chatId: string): void {
    const { since: _, ...spent } = this.#owed.get(chatId)!;
    this.#owed.delete(chatId);
    // An agent that only waits takes nothing worth writing down.
    if (spent.seconds < 0.05 && spent.writtenMb < 1) return;
    for (const heard of this.#spenders) heard(chatId, spent);
  }

  /** Tells the screens only what a person would see change. */
  #measured(): void {
    for (const heard of this.#samplers) heard();
    const { room } = this;
    for (const job of room.jobs) this.#count(job);
    const at = this.#door.readAt;
    if (at !== null && at !== this.#readAt) {
      this.#readAt = at;
      this.#read(at, room);
    }
    for (const [chatId, { seconds, since }] of this.#owed)
      if (seconds >= HALF_A_MINUTE || Date.now() - since >= MINUTE) this.#tellSpent(chatId);
    const { load, cores, memory, disk } = room;
    if (!disk.pressure.ok) this.#diskLow = true;
    else if (disk.free_mb - disk.pressure.max > this.#door.config.DiskResumeMb)
      this.#diskLow = false;
    const shown = JSON.stringify([
      Math.round(percent(load, cores) / 5),
      gb(memory.free_mem_after_reservations),
      Math.round(disk.free_mb / 1_024),
      this.#diskLow,
    ]);
    if (shown === this.#shown) return;
    this.#shown = shown;
    this.#tell();
  }

  /** Hands on one reading. Who waits and what a command holds is known by the door's own list. */
  #read(at: number, room: Room): void {
    const took = new Map<string | null, Spent & { waits: boolean }>();
    for (const [who, spent] of this.#took) took.set(who, { ...spent, waits: false });
    for (const { owner = null, state, blocker, used_mb } of room.jobs) {
      const known = took.get(owner);
      const one = known ?? { seconds: 0, peakMb: 0, writtenMb: 0, waits: false };
      // What an agent holds has its commands in it already.
      const mb = this.#took.get(owner)?.peakMb ? 0 : (used_mb ?? 0);
      const waits = one.waits || (state === "queued" && blocker !== null);
      took.set(owner, { ...one, peakMb: one.peakMb + mb, waits });
    }
    const reading = { at, room, took, ran: this.#ran };
    this.#took = new Map();
    this.#ran = 0;
    for (const heard of this.#readers) heard(reading);
  }
}

/** What Interfusion itself runs, for no chat. No chat has this name. */
export const APP = "app";
const both = (had: Spent | undefined, more: Spent): Spent => ({
  seconds: (had?.seconds ?? 0) + more.seconds,
  peakMb: Math.max(had?.peakMb ?? 0, more.peakMb),
  writtenMb: (had?.writtenMb ?? 0) + more.writtenMb,
});

/** A command as it was typed, without the shell that runs it. */
export const typed = (cmd: ReadonlyArray<string>) =>
  (cmd.length === 3 && /^-l?c$/.test(cmd[1]!) ? cmd[2]! : cmd.join(" ")).slice(0, 300);
export const gb = (mb: number) => Math.round((mb / 1_024) * 10) / 10;
export const percent = (part: number, whole: number) =>
  Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
