/**
 * What an agent and all it started takes of this computer, from the programs the door reads anyway.
 * Linux adds a child that ended to whoever waited for it; macOS does not, so what lived between two
 * readings is missing there. The door counts its own jobs: their time is taken off here.
 */
import * as NodeFS from "node:fs";

import type { Program } from "./readings.ts";

/** What one agent took since the last reading, and the memory it holds now. */
export interface Taken {
  readonly seconds: number;
  /** Null where the system does not say it (macOS). */
  readonly writtenMb: number | null;
  readonly mb: number;
}
/** A job of the door, as far as it matters here. */
export interface DoorJob {
  readonly id: string;
  readonly runner_pid: number;
  /** Set when it runs in a unit of the system, so nothing here ever waits for it. */
  readonly unit: string | null;
  readonly cpu_s?: number | null;
}
interface Member {
  readonly who: string;
  /** The job of the door it belongs to, which counts its time. */
  readonly job: string | null;
  readonly pid: number;
  readonly parent: string | null;
  own: number;
  reaped: number;
  written: number | null;
}

const MB = 1024 * 1024;
const keyOf = ({ pid, start }: Program) => `${pid}:${start}`;
const gone = (error: unknown) =>
  ["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code!);

/** A file of a program under /proc, or null when it ended or is not ours to read. */
function said(pid: number, file: string): string | null {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/${file}`, "latin1");
  } catch (error) {
    if (gone(error)) return null;
    throw error;
  }
}
/** Which chat and which job of the door a program was started in, as its environment says. */
function startedIn(pid: number): { readonly chat: string | null; readonly job: string | null } {
  const words = process.platform === "linux" ? (said(pid, "environ")?.split("\0") ?? []) : [];
  const of = (name: string) =>
    words.find((one) => one.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
  return { chat: of("INTERFUSION_CHAT_ID"), job: of("INTERFUSION_DOOR_JOB") };
}
/** Bytes it wrote to a disk, those of the children it waited for included. */
function writtenBy(pid: number): number | null {
  const words = process.platform === "linux" ? said(pid, "io") : null;
  if (words === null) return null;
  const of = (name: string) => Number(new RegExp(`^${name}: (\\d+)`, "m").exec(words)?.[1] ?? 0);
  return Math.max(0, of("write_bytes") - of("cancelled_write_bytes"));
}
/** Memory that is its own. Pages several programs share would count once for each of them. */
function heldBy(program: Program): number {
  const words = process.platform === "linux" ? said(program.pid, "status") : null;
  const own = words === null ? null : /^RssAnon:\s+(\d+)/m.exec(words)?.[1];
  return own == null ? program.mb : Number(own) / 1024;
}

export class Takings {
  /** The program of each agent, and when it began once it was seen. */
  readonly #roots = new Map<number, { readonly who: string; start: number | null }>();
  #members = new Map<string, Member>();
  /** Programs that belong to nobody here. Each is asked once. */
  #others = new Set<string>();

  /** Seconds the programs of each job that is seen here took so far. */
  #jobs = new Map<string, number>();
  secondsOf(job: string): number {
    return this.#jobs.get(job) ?? 0;
  }

  watch(pid: number, who: string): void {
    this.#roots.set(pid, { who, start: null });
  }

  /** The agent is gone. What it left running is still its own. */
  leave(pid: number): void {
    this.#roots.delete(pid);
  }

  /** Whether there is anything to read the list of programs for. */
  get active(): boolean {
    return this.#roots.size > 0 || this.#members.size > 0;
  }

  /** `jobs`: those the door runs now. `jobOf`: any of its own, also one that is over. */
  read(
    programs: ReadonlyArray<Program>,
    jobs: ReadonlyArray<DoorJob>,
    jobOf: (id: string) => DoorJob | null,
  ): ReadonlyMap<string, Taken> {
    const byPid = new Map(programs.map((one) => [one.pid, one]));
    const runners = new Map(jobs.map((one) => [one.runner_pid, one.id]));
    const before = this.#members;
    const now = new Map<string, Member>();
    const others = new Set<string>();
    const began = new Map<string, number>();
    const taken = new Map<string, { seconds: number; written: number | null; mb: number }>();
    const add = (who: string, more: { seconds?: number; written?: number; mb?: number }) => {
      const had = taken.get(who) ?? { seconds: 0, written: null, mb: 0 };
      taken.set(who, {
        seconds: had.seconds + (more.seconds ?? 0),
        written: more.written === undefined ? had.written : (had.written ?? 0) + more.written,
        mb: had.mb + (more.mb ?? 0),
      });
    };

    /** Finds out whose a program is, its parents first. */
    const place = (one: Program, seen = new Set<number>()): Member | null => {
      const key = keyOf(one);
      const placed = now.get(key);
      if (placed !== undefined) return placed;
      if (others.has(key) || seen.has(one.pid)) return null;
      seen.add(one.pid);
      const member = (who: string, job: string | null, parent: string | null) => {
        const fresh = {
          who,
          job,
          pid: one.pid,
          parent,
          own: one.own,
          reaped: one.reaped,
          written: writtenBy(one.pid),
        };
        now.set(key, fresh);
        return fresh;
      };
      const above = byPid.get(one.parent);
      // A parent cannot be younger: that number is another program's by now.
      const parent = above === undefined || above.start > one.start ? null : place(above, seen);
      // Who waits for it changes when its parent ends first.
      const under = parent === null ? null : keyOf(above!);
      const had = before.get(key);
      if (had !== undefined) return member(had.who, had.job, under);
      const root = this.#roots.get(one.pid);
      if (root !== undefined && (root.start === null || root.start === one.start)) {
        root.start = one.start;
        return member(root.who, null, null);
      }
      if (this.#others.has(key)) return (others.add(key), null);
      const from = startedIn(one.pid);
      const who =
        parent?.who ??
        [...this.#roots.values()].find((agent) => agent.who === from.chat)?.who ??
        null;
      if (who === null) return (others.add(key), null);
      const job =
        parent?.job ??
        (parent === null ? null : (runners.get(parent.pid) ?? null)) ??
        (from.job !== null && jobOf(from.job) !== null ? from.job : null);
      return member(who, job, under);
    };
    for (const one of programs) place(one);
    for (const root of this.#roots.values())
      if (root.start !== null)
        began.set(root.who, Math.min(began.get(root.who) ?? Infinity, root.start));

    // What went, under the nearest program above it that is still there: its time is in there now.
    const over = new Map<string, { seconds: number; written: number }>();
    const jobSeconds = new Map<string, number>();
    for (const [key, { job, own, reaped }] of before)
      if (job !== null && !now.has(key))
        jobSeconds.set(job, (jobSeconds.get(job) ?? 0) + own + reaped);
    for (const [key, one] of before) {
      if (now.has(key)) continue;
      let at = one.parent;
      while (at !== null && !now.has(at)) at = before.get(at)?.parent ?? null;
      if (at === null) continue;
      const sum = over.get(at) ?? { seconds: 0, written: 0 };
      const run = runners.get(one.pid) ?? this.#ran.get(key);
      const job = run === undefined ? null : jobOf(run);
      // What waited for a job holds all of its time: the part the door counted is not counted again.
      const known =
        run === undefined || job?.unit != null
          ? 0
          : Math.max(job?.cpu_s ?? 0, jobSeconds.get(run) ?? 0);
      over.set(at, {
        seconds: sum.seconds + (one.job === null ? one.own + Math.max(one.reaped, known) : 0),
        written: sum.written + (one.written ?? 0),
      });
    }

    for (const one of programs) {
      const key = keyOf(one);
      const member = now.get(key);
      if (member === undefined) continue;
      const had = before.get(key);
      // One that ran before its agent did is counted from here on.
      const old = had === undefined && one.start < (began.get(member.who) ?? 0);
      const from = had ?? (old ? member : { own: 0, reaped: 0, written: 0 });
      const under = over.get(key) ?? { seconds: 0, written: 0 };
      const isRunner = runners.has(one.pid) || this.#ran.has(key);
      const own = Math.max(0, member.own - from.own);
      const reaped = isRunner ? 0 : Math.max(0, member.reaped - from.reaped - under.seconds);
      add(member.who, {
        mb: heldBy(one),
        ...(member.job === null ? { seconds: own + reaped } : {}),
        ...(member.written === null
          ? {}
          : { written: Math.max(0, member.written - (from.written ?? 0) - under.written) }),
      });
    }
    // A job is off the list the moment it ends, and its runner still has a moment to live.
    const ran = new Map<string, string>();
    for (const [key, { pid }] of now) {
      const job = runners.get(pid) ?? this.#ran.get(key);
      if (job !== undefined) ran.set(key, job);
    }
    this.#ran = ran;
    const seconds = new Map<string, number>();
    for (const { job, own, reaped } of now.values())
      if (job !== null) seconds.set(job, (seconds.get(job) ?? 0) + own + reaped);
    this.#jobs = seconds;
    this.#members = now;
    this.#others = others;
    return new Map(
      [...taken].map(([who, { seconds, written, mb }]) => [
        who,
        { seconds, writtenMb: written === null ? null : written / MB, mb },
      ]),
    );
  }
  /** The programs that waited for a job of the door, and which. */
  #ran = new Map<string, string>();
}
