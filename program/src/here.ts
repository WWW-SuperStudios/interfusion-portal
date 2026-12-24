/**
 * What the setup said about this computer: its name, and what its owner allows. The
 * agents may have admin rights where this runs, so nobody outside trusts these files: the script on
 * the computer around a sealed space keeps the limits itself, and reads from here only what is asked.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { PortalSpace } from "../lib/contracts/portal.ts";

import type { Size, SpaceHere } from "./computers.ts";
import { hoursOf } from "./hours.ts";
import { Refused } from "./refused.ts";

export interface Here {
  /** What the computer around a space calls it, so that one that is made anew is the same one. */
  readonly id?: string;
  readonly name: string;
  readonly platform: string;
  readonly space: "sealed" | "whole";
  /** The most hours, or null for no limit. */
  readonly hours: string | null;
  /**
   * How many minutes the clock of the computer around a space is ahead of UTC. Its hours go by that
   * clock, and a space may be in another zone: it has the one from when it was made.
   */
  readonly offset?: number;
  /** What the space has now, and the most it may have. Only for a sealed one. */
  readonly size?: Size;
  readonly most?: Size;
}

const isSize = (one: unknown): one is Size =>
  typeof one === "object" &&
  one !== null &&
  ["cpus", "memoryMb", "diskMb"].every((name) => {
    const value = (one as Record<string, unknown>)[name];
    return Number.isSafeInteger(value) && (value as number) > 0;
  });

// A day has as many minutes, and no clock is a day ahead of another.
const DAY = 24 * 60;

/** What the setup gave, or what of it is not right. */
export function hereFrom(text: string): Here {
  const said = JSON.parse(text) as Partial<Here>;
  const wrong = (what: string) => new Refused(`The setup gave no proper ${what}.`);
  if (typeof said.name !== "string" || said.name.trim() === "") throw wrong("name");
  if (said.id !== undefined && !/^[\w-]{8,64}$/.test(said.id)) throw wrong("id");
  if (typeof said.platform !== "string") throw wrong("system");
  if (said.space !== "sealed" && said.space !== "whole") throw wrong("space");
  if (said.hours !== null) hoursOf(String(said.hours));
  if (said.offset !== undefined && !(Number.isInteger(said.offset) && Math.abs(said.offset) < DAY))
    throw wrong("clock");
  if (said.space === "sealed" && !(isSize(said.size) && isSize(said.most))) throw wrong("size");
  return said as Here;
}

const fileIn = (folder: string) => NodePath.join(folder, "here.json");
export const readHere = (folder: string): Here | null =>
  NodeFS.existsSync(fileIn(folder)) ? hereFrom(NodeFS.readFileSync(fileIn(folder), "utf8")) : null;
export function writeHere(folder: string, here: Here): void {
  NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = fileIn(folder);
  NodeFS.writeFileSync(`${file}.part`, JSON.stringify(here), { mode: 0o600 });
  NodeFS.renameSync(`${file}.part`, file);
}

/** The computer around looks here once a minute. After this long without it, nothing looks after the space. */
// Nobody says that a timer on another computer does not run.
const UNWATCHED_MS = 10 * 60_000;

/** The sealed space this runs in, and what the computer around it is asked for. */
export class SealedSpace implements SpaceHere {
  readonly #here: () => Here;
  readonly #since = Date.now();
  #looked: number | null = null;
  #coming: Size | null = null;

  constructor(here: () => Here) {
    this.#here = here;
  }

  readonly now = (): PortalSpace => {
    const { size, most } = this.#here();
    const coming = this.#coming;
    const same = coming !== null && JSON.stringify(coming) === JSON.stringify(size);
    return {
      kind: "sealed",
      ...size!,
      most: most!,
      ...(coming === null || same ? {} : { coming }),
    };
  };

  readonly set = (wanted: Partial<Size>): PortalSpace => {
    const { size, most, name } = this.#here();
    const next = { ...size!, ...this.#coming, ...wanted };
    const words: Record<keyof Size, string> = {
      cpus: "processors",
      memoryMb: "MB of memory",
      diskMb: "MB of disk",
    };
    for (const part of ["cpus", "memoryMb", "diskMb"] as const)
      if (next[part] > most![part])
        throw new Refused(
          `${name} allows at most ${most![part]} ${words[part]}. More is set there: interfusion-portal space.`,
        );
    if (next.diskMb < size!.diskMb)
      throw new Refused(`A disk only grows, and it has ${size!.diskMb} MB now.`);
    if (next.memoryMb < LEAST_MB) throw new Refused(`It needs at least ${LEAST_MB} MB of memory.`);
    this.#coming = next;
    return this.now();
  };

  /** Null when the computer around is held awake while work runs, or why that is not so. */
  keptAwake(): string | null {
    return this.unwatched()
      ? "nothing on the computer around this space looks after it. Run the setup there again."
      : null;
  }

  readonly unwatched = (): boolean => Date.now() - (this.#looked ?? this.#since) > UNWATCHED_MS;

  /**
   * What the script around the space is told each time it looks: plain numbers, one a line. It reads
   * nothing else, and does no more than its own limits allow.
   */
  wish(input: {
    readonly busy: boolean;
    readonly rests: string | null | undefined;
    /** Whether it works by hours, whoever set them. */
    readonly hours: boolean;
  }): string {
    this.#looked = Date.now();
    const { rests, busy, hours } = input;
    const size = this.#coming ?? this.#here().size!;
    return [
      // 0: it takes work. 1: it rests until somebody starts it. Else the second it wants to be back.
      `rest_until=${rests === undefined ? 0 : rests === null ? 1 : Math.floor(Date.parse(rests) / 1_000)}`,
      `busy=${busy ? 1 : 0}`,
      // Within them it is kept awake, so that work which comes later finds it.
      `hours=${hours ? 1 : 0}`,
      `cpus=${size.cpus}`,
      `memory_mb=${size.memoryMb}`,
      `disk_mb=${size.diskMb}`,
      `gone=${this.#gone ? 1 : 0}`,
      "",
    ].join("\n");
  }

  #gone = false;
  readonly end = (): void => {
    this.#gone = true;
  };
}
/** Claude, a build and the system beside them do not fit in less. */
// What Claude Code and Ubuntu ask for themselves.
export const LEAST_MB = 4_096;
