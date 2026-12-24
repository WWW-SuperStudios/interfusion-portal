/**
 * What this computer remembers of the others: their keys, invitations, hours and the work it sent.
 * It stands in one folder, held by one program at a time, so that Interfusion takes over what Portal
 * did alone, and Portal goes on with it when Interfusion is gone.
 */
import * as NodeFS from "node:fs";
import type * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";

import { holdLockFile } from "../lib/shared/serverOwnershipLock.ts";

import { ALWAYS, type KeptHours } from "./hours.ts";
import type { Computer, Invitation } from "./model.ts";
import type { Run } from "./runs.ts";
import type { Shelf } from "./computers.ts";
import { Refused } from "./refused.ts";

/** The folder in the person's own home that Portal and Interfusion share. */
export const PORTAL_FOLDER = ".interfusion-portal";
const VERSION = 1;

interface State {
  readonly version: typeof VERSION;
  /** What the others know this computer by. */
  readonly id: string;
  readonly computers: ReadonlyArray<Computer>;
  readonly invitations: ReadonlyArray<Invitation>;
  readonly hours: KeptHours;
  readonly runs: ReadonlyArray<Run>;
  /** The largest memory of the last programs of each agent. */
  readonly sizes: Readonly<Record<string, ReadonlyArray<number>>>;
  /** Where copies of other computers' projects are, whichever program made them. */
  readonly places: ReadonlyArray<string>;
  /** The programs that gave what they kept of the computers before, each once and never again. */
  readonly tookIn?: ReadonlyArray<string>;
}
/** The file is there and is no list of computers any more. A copy of it can take its place. */
export class Unreadable extends Error {}
const fileIn = (folder: string) => NodePath.join(folder, "portal.json");

/** Who looks after the folder now, and where a command reaches it. */
export interface Holder {
  readonly pid: number;
  /** `app`: Interfusion, which nobody asks to step aside. */
  readonly kind: "app" | "alone";
  readonly name: string;
  readonly address: string;
  /** The file with the key that lets a command in. */
  readonly key: string;
}
const holderAt = (folder: string) => NodePath.join(folder, "holder.json");
export const holderOf = (folder: string): Holder | null => {
  const file = holderAt(folder);
  if (!NodeFS.existsSync(file)) return null;
  return JSON.parse(NodeFS.readFileSync(file, "utf8")) as Holder;
};
export const lockOf = (folder: string) => NodePath.join(folder, "portal.lock");

const written = (file: string, text: string) => {
  const part = `${file}.part`;
  const handle = NodeFS.openSync(part, "w", 0o600);
  try {
    NodeFS.writeFileSync(handle, text);
    NodeFS.fsyncSync(handle);
  } finally {
    NodeFS.closeSync(handle);
  }
  NodeFS.renameSync(part, file);
};

export class PortalFile implements Shelf {
  readonly folder: string;
  readonly #lock: NodeSqlite.DatabaseSync;
  readonly #file: string;
  #state: State;

  private constructor(folder: string, lock: NodeSqlite.DatabaseSync, state: State) {
    this.folder = folder;
    this.#lock = lock;
    this.#file = fileIn(folder);
    this.#state = state;
  }

  /** Null while another program looks after it. `id`: what this computer is called from now on. */
  static open(folder: string, id: string, waitMs: number): PortalFile | null {
    NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const lock = holdLockFile(lockOf(folder), waitMs);
    if (lock === null) return null;
    try {
      const file = fileIn(folder);
      const had = NodeFS.existsSync(file) ? read(file) : null;
      const state: State =
        had === null
          ? {
              version: VERSION,
              id,
              computers: [],
              invitations: [],
              hours: ALWAYS,
              runs: [],
              sizes: {},
              places: [],
            }
          : had.id === id
            ? had
            : {
                ...had,
                id,
                // They go on knowing this computer by the name it had when they were added.
                computers: had.computers.map((one) => ({ ...one, as: one.as ?? had.id })),
              };
      const self = new PortalFile(folder, lock, state);
      if (state !== had) self.#write();
      return self;
    } catch (error) {
      lock.close();
      throw error;
    }
  }

  /** The id in a folder that is there already, which a program that has none of its own goes on with. */
  static idIn(folder: string): string | null {
    const file = fileIn(folder);
    return NodeFS.existsSync(file) ? read(file).id : null;
  }

  /** What is in a folder now, or null when nothing is. Refuses what is not whole. */
  static textIn(folder: string): string | null {
    const file = fileIn(folder);
    if (!NodeFS.existsSync(file)) return null;
    read(file);
    return NodeFS.readFileSync(file, "utf8");
  }
  /** Keeps a copy of it, keys and all, for this account alone to read. */
  static keepCopy(text: string, to: string): void {
    written(to, text);
  }
  /** Puts a copy in place while nobody holds the folder. What it replaces goes to `aside`. */
  static putBack(folder: string, copy: string, aside: string): void {
    read(copy);
    const lock = holdLockFile(lockOf(folder), 0);
    if (lock === null)
      throw new Refused(
        `${holderOf(folder)?.name ?? "Another program"} looks after your computers now. End it first.`,
      );
    try {
      const file = fileIn(folder);
      if (NodeFS.existsSync(file)) NodeFS.renameSync(file, NodePath.join(aside, "portal.json"));
      written(file, NodeFS.readFileSync(copy, "utf8"));
    } finally {
      lock.close();
    }
  }

  /** Says where commands reach whoever holds this. */
  answers(holder: Holder): void {
    written(holderAt(this.folder), JSON.stringify(holder));
  }

  close(): void {
    NodeFS.rmSync(holderAt(this.folder), { force: true });
    this.#lock.close();
  }

  #write(): void {
    written(this.#file, JSON.stringify(this.#state));
  }
  #change(change: Partial<State>): void {
    this.#state = { ...this.#state, ...change };
    this.#write();
  }

  readonly computers = (): ReadonlyArray<Computer> => this.#state.computers;
  readonly invitations = (): ReadonlyArray<Invitation> => this.#state.invitations;
  readonly keep = (one: Computer | Invitation): void => {
    if (one.kind === "computer") this.#change({ computers: put(this.#state.computers, one) });
    else this.#change({ invitations: put(this.#state.invitations, one) });
  };
  readonly forget = (id: string): void =>
    this.#change({
      computers: this.#state.computers.filter((one) => one.id !== id),
      invitations: this.#state.invitations.filter((one) => one.id !== id),
    });

  get hours(): KeptHours {
    return this.#state.hours;
  }
  set hours(hours: KeptHours) {
    this.#change({ hours });
  }

  get runs(): ReadonlyArray<Run> {
    return this.#state.runs;
  }
  putRun(run: Run): void {
    this.#change({ runs: put(this.#state.runs, run) });
  }
  dropRun(id: string): void {
    this.#change({ runs: this.#state.runs.filter((one) => one.id !== id) });
  }

  readonly sizes = (of: string, peaks?: ReadonlyArray<number>): ReadonlyArray<number> => {
    if (peaks !== undefined) this.#change({ sizes: { ...this.#state.sizes, [of]: peaks } });
    return this.#state.sizes[of] ?? [];
  };

  /** Where copies may be, this one's own folder first. It is remembered for whoever comes next. */
  placesWith(own: string): ReadonlyArray<string> {
    const { places } = this.#state;
    if (!places.includes(own)) this.#change({ places: [...places, own] });
    return [own, ...places.filter((one) => one !== own)];
  }

  /**
   * Takes over what a program kept elsewhere before, once: nothing that is here is written over. It
   * is said here that `by` gave it, so that an old copy of its records brings nothing back.
   */
  takeIn(
    by: string,
    from: {
      readonly computers: ReadonlyArray<Computer>;
      readonly invitations: ReadonlyArray<Invitation>;
      readonly hours: KeptHours;
    },
  ): void {
    const { computers, invitations, hours, tookIn = [] } = this.#state;
    if (tookIn.includes(by)) return;
    const more = <A extends { readonly id: string }>(
      had: ReadonlyArray<A>,
      come: ReadonlyArray<A>,
    ) => [...had, ...come.filter(({ id }) => !had.some((one) => one.id === id))];
    this.#change({
      computers: more(computers, from.computers),
      invitations: more(invitations, from.invitations),
      hours: hours.hours === null && hours.said === null ? from.hours : hours,
      tookIn: [...tookIn, by],
    });
    const now = read(this.#file);
    const lost = from.computers.filter(({ id }) => !now.computers.some((one) => one.id === id));
    if (lost.length > 0)
      throw new Error(
        `${this.#file} did not take in ${lost.map(({ name }) => name).join(", ")}. What was there before is untouched.`,
      );
  }
}

const put = <A extends { readonly id: string }>(all: ReadonlyArray<A>, one: A) =>
  all.some(({ id }) => id === one.id)
    ? all.map((had) => (had.id === one.id ? one : had))
    : [...all, one];

/** What is not a file of this kind stops the program that wanted it, and is never written over. */
function read(file: string): State {
  let said: Partial<State>;
  try {
    said = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Partial<State>;
  } catch (cause) {
    throw new Unreadable(
      `${file} cannot be read. It holds the keys of your computers: put it right, or move it away and add them again.`,
      { cause },
    );
  }
  if (said.version !== VERSION)
    throw new Error(
      `${file} was written by a newer Portal (${String(said.version)}). Update this one, or move the file away.`,
    );
  if (typeof said.id !== "string" || !Array.isArray(said.computers))
    throw new Unreadable(`${file} is not whole. Nothing in it was changed.`);
  return said as State;
}
