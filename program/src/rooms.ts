/**
 * How much memory an agent takes here, measured while it runs, and whether one more fits. The
 * commands it runs are not in it: the door admits those one by one.
 */
import type { Machine } from "./machine.ts";
import { gb } from "./machine.ts";

/** The runs an agent's size is taken from. An old one says little about the program of today. */
const KEPT = 20;
/** Nine of ten were no larger, so one odd run neither blocks the rest nor is forgotten. */
const SHARE = 0.9;
/** With fewer of its own a project says less than all runs of that agent do. */
const OWN_RUNS = 5;

/** An agent, and the project it works in. Null where nobody knows it, as for work from elsewhere. */
export interface Sized {
  readonly instanceId: string;
  readonly projectId: string | null;
}
interface Running extends Sized {
  readonly group: number;
  peak: number;
}

export class Rooms {
  readonly #machine: Machine;
  readonly #kept: (of: string, peaks?: ReadonlyArray<number>) => ReadonlyArray<number>;
  readonly #running = new Set<Running>();

  constructor(input: {
    readonly machine: Machine;
    /** Reads the last sizes, or keeps new ones. */
    readonly kept: (of: string, peaks?: ReadonlyArray<number>) => ReadonlyArray<number>;
  }) {
    this.#machine = input.machine;
    this.#kept = input.kept;
    input.machine.sampled(() => {
      for (const one of this.#running)
        one.peak = Math.max(one.peak, this.#machine.usedBy(one.group) ?? 0);
    });
  }

  /** An agent's program runs, for this chat. What comes back is called when it is gone. */
  runs({ instanceId, projectId }: Sized, group: number, chatId: string | null): () => void {
    const one = { instanceId, projectId, group, peak: 0 };
    const unwatch = this.#machine.watch(group, chatId);
    this.#running.add(one);
    return () => {
      unwatch();
      if (!this.#running.delete(one) || one.peak === 0) return;
      for (const of of [instanceId, ...(projectId === null ? [] : [`${instanceId}:${projectId}`])])
        this.#kept(of, [...this.#kept(of), one.peak].slice(-KEPT));
    };
  }

  /** What one takes at its largest, in MB, or null before the first was measured. */
  size({ instanceId, projectId }: Sized): number | null {
    const now = [...this.#running].filter((one) => one.instanceId === instanceId && one.peak > 0);
    const peaks = (of: string, running: ReadonlyArray<Running>) =>
      [...this.#kept(of), ...running.map(({ peak }) => peak)].toSorted((a, b) => a - b);
    // One project brings more tools and files along than another.
    const own =
      projectId === null
        ? []
        : peaks(
            `${instanceId}:${projectId}`,
            now.filter((one) => one.projectId === projectId),
          );
    const all = own.length >= OWN_RUNS ? own : peaks(instanceId, now);
    return all[Math.ceil(all.length * SHARE) - 1] ?? null;
  }

  /** Free memory without what the agents that run already will still take. */
  get freeMb(): number {
    let free = this.#machine.room.memory.free_mem_after_reservations;
    for (const one of this.#running)
      free -= Math.max(0, (this.size(one) ?? 0) - (this.#machine.usedBy(one.group) ?? 0));
    return Math.round(free);
  }

  /**
   * Why one more does not fit now, besides those on their way. `ending`: how many here will give
   * their memory back by themselves. Without any one more starts, so nothing waits for what never comes.
   */
  noRoom(more: Sized, coming: ReadonlyArray<Sized>, ending = this.#running.size): string | null {
    const size = this.size(more);
    if (size === null) return null;
    const taken = coming.reduce((sum, one) => sum + (this.size(one) ?? 0), 0);
    return tooLittle(this.freeMb - taken, size, ending);
  }
}

/** The same rule for this computer and for another one, by what it says of itself. */
export const tooLittle = (freeMb: number, sizeMb: number, ending: number): string | null =>
  ending === 0 || freeMb >= sizeMb
    ? null
    : `It needs about ${gb(sizeMb)} GB of memory and ${gb(Math.max(0, freeMb))} GB is free.`;
