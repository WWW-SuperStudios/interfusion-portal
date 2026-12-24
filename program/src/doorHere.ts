/** The door of the computer a command is typed on, by hand: what `interfusion door <verb>` does there. */
import type { JobRecord } from "../lib/machine/index.ts";

import { type Machine, typed } from "./machine.ts";
import { Refused } from "./refused.ts";

/** One command of the door, as `interfusion door job` shows it. */
interface Shown {
  readonly job: string;
  readonly state: "queued" | "running" | "done" | "stopped" | "unknown";
  readonly command: string;
  readonly folder: string;
  readonly exit: number | null;
  readonly ranSeconds?: number;
  readonly waitsFor?: string;
  readonly stopped?: string;
  readonly log?: string;
  readonly said: ReadonlyArray<string>;
}

const UNITS = { s: 1, m: 60, h: 3_600 } as const;
const secondsOf = (words: string): number => {
  if (!/^[1-9]\d*[smh]$/.test(words)) throw new Refused("Write the deadline like 90s, 20m or 2h.");
  return Number(words.slice(0, -1)) * UNITS[words.at(-1) as keyof typeof UNITS];
};

const shown = (id: string, job: JobRecord | null): Shown => {
  if (job === null) throw new Refused(`This computer knows no command ${id}.`);
  return {
    job: job.id,
    state: job.state === "granted" ? "running" : job.state,
    command: typed(job.cmd),
    folder: job.cwd,
    // One that was ended did not succeed, whatever its last program said.
    exit: job.state === "stopped" && job.exit === 0 ? null : job.exit,
    ...(job.ran_s === null ? {} : { ranSeconds: job.ran_s }),
    ...(job.state === "queued" && job.blocker !== null ? { waitsFor: job.blocker } : {}),
    ...(job.stop_reason === null ? {} : { stopped: job.stop_reason }),
    ...(job.log === undefined ? {} : { log: job.log }),
    said: job.tail ?? [],
  };
};

export const doorVerbs = (machine: Machine) => ({
  long: async (one: {
    readonly command: string;
    readonly reason: string;
    readonly deadline: string;
    readonly folder: string;
    readonly owner: string | null;
    readonly env: Readonly<Record<string, string>>;
  }) => {
    const { deadline, ...rest } = one;
    const { job, log } = await machine.long({ ...rest, seconds: secondsOf(deadline) });
    return { job, log, next: `interfusion door wait ${job}` };
  },
  job: (id: string) => shown(id, machine.job(id)),
  wait: async (id: string, gone: AbortSignal | undefined) =>
    shown(id, await machine.ended(id, gone)),
  /** `may` refuses when it is not the caller's to end. */
  stop: async (id: string, may: (owner: string | null) => void) => {
    const job = machine.job(id);
    if (shown(id, job).state !== "queued" && job!.ended_at !== null)
      throw new Refused("It has ended already.");
    may(job!.owner ?? null);
    await machine.end(id);
    return shown(id, machine.job(id));
  },
});

export interface DoorAsked {
  readonly id: string;
  readonly input?: Readonly<Record<string, unknown>>;
}
/** The same for an agent that works here for another computer. Its home listed the commands. */
export function doorHere(
  machine: Machine,
  { id, input = {} }: DoorAsked,
  by: {
    readonly chat: string;
    readonly env: Readonly<Record<string, string>>;
    readonly folder: string | null;
    readonly gone: AbortSignal;
  },
): unknown {
  const door = doorVerbs(machine);
  const text = (name: string, usual?: string | null): string => {
    const value = input[name] ?? usual;
    if (typeof value !== "string" || value === "") throw new Refused(`It needs ${name}.`);
    return value;
  };
  switch (id) {
    case "door.long":
      return door.long({
        command: text("command"),
        reason: text("reason"),
        deadline: text("deadline"),
        folder: text("checkout", by.folder),
        owner: by.chat,
        env: (input["env"] as Readonly<Record<string, string>> | undefined) ?? by.env,
      });
    case "door.job":
      return door.job(text("job"));
    case "door.wait":
      return door.wait(text("job"), by.gone);
    case "door.stop":
      return door.stop(text("job"), (owner) => {
        if (owner !== by.chat) throw new Refused("Another chat started this. Only it ends it.");
      });
    default:
      throw new Refused(`The door has no ${id}.`);
  }
}
