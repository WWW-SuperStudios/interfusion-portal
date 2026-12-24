/**
 * When this computer takes work. Whoever owns it says so on it: hours, a rest, or a start outside
 * them. Home asks for hours and rests too, and those only make it less: nothing from another
 * computer widens what was said here, or ends a rest that was asked for here.
 */
import type { PortalTimes } from "../lib/contracts/portal.ts";

import { Refused } from "./refused.ts";

/** Somebody's own word beside the hours. */
interface Word {
  readonly takes: boolean;
  /** When the hours count again; null when only another word ends it. */
  readonly until: string | null;
  readonly why?: string;
}
export interface KeptHours {
  /** What home asked for, and its word. */
  readonly hours: string | null;
  readonly said: Word | null;
  /** The same as somebody said it on this computer. It comes first. */
  readonly own?: { readonly hours: string | null; readonly said: Word | null };
}
export const ALWAYS: KeptHours = { hours: null, said: null };
/** Who asks: somebody at this computer, or another one. */
export type Asker = "here" | "home";

const HOURS = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE = 60_000;
/** In minutes. */
const DAY = 24 * 60;
/** Hours repeat every day; on the day a clock is moved, an hour later or earlier. */
const AHEAD = 26 * 60;

/** `23:00-08:00`, or a refusal that shows how it is written. */
export function hoursOf(words: string): string | null {
  if (words === "always") return null;
  const [, from, fromMinute, to, toMinute] = HOURS.exec(words) ?? [];
  if (from === undefined) throw new Refused(`Say the hours like 23:00-08:00, or always.`);
  if (from === to && fromMinute === toMinute)
    throw new Refused("It would begin and end at the same time. Say always instead.");
  return words;
}

/** The minute of the day it is then, by a clock so many minutes ahead of UTC, or by this one's own. */
const minuteOf = (at: Date, offset: number | null): number =>
  offset === null
    ? at.getHours() * 60 + at.getMinutes()
    : (at.getUTCHours() * 60 + at.getUTCMinutes() + offset + DAY) % DAY;
/** Whether a moment lies in these hours, by that clock. */
function within(hours: string | null, at: Date, offset: number | null): boolean {
  if (hours === null) return true;
  const [, h1, m1, h2, m2] = HOURS.exec(hours)!;
  const [from, to] = [Number(h1) * 60 + Number(m1), Number(h2) * 60 + Number(m2)];
  const now = minuteOf(at, offset);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** The next moment this says something else, or null when it does not within a day. */
function next(says: (at: Date) => boolean, from: Date): string | null {
  const was = says(from);
  // Minute by minute on the real clock, so that a day with 23 or 25 hours is right by itself.
  const first = Math.floor(from.getTime() / MINUTE) * MINUTE;
  for (let n = 1; n <= AHEAD; n += 1) {
    const at = new Date(first + n * MINUTE);
    if (says(at) !== was) return at.toISOString();
  }
  return null;
}
const counts = (word: Word | null, at: Date): word is Word =>
  word !== null && (word.until === null || Date.parse(word.until) > at.getTime());

const clockOf = (at: string, offset: number | null) => {
  const minute = minuteOf(new Date(at), offset);
  return [Math.floor(minute / 60), minute % 60].map((n) => String(n).padStart(2, "0")).join(":");
};
const spoken = (hours: string) => hours.replace("-", " to ");

interface Input {
  /** What a person calls this computer. */
  readonly name: string;
  /** The hours the setup of this computer wrote down. `keep` answers whether there is one that does. */
  readonly setup: {
    readonly hours: () => string | null;
    readonly keep: (hours: string | null) => boolean;
    /** How far the clock that counts is ahead of UTC, in minutes. Null for this computer's own. */
    readonly offset: () => number | null;
  };
  readonly read: () => KeptHours;
  readonly keep: (now: KeptHours) => void;
  /** Hears that it takes work from now on, or no more. */
  readonly changed: () => void;
}

export class Hours {
  readonly #name: string;
  readonly #setup: Input["setup"];
  readonly #read: () => KeptHours;
  readonly #keep: (now: KeptHours) => void;
  readonly #changed: () => void;
  #timer: NodeJS.Timeout | null = null;
  #last = "";

  constructor(input: Input) {
    this.#name = input.name;
    this.#setup = input.setup;
    this.#read = input.read;
    this.#keep = input.keep;
    this.#changed = input.changed;
  }

  start(): void {
    this.#last = JSON.stringify(this.now);
    this.#follow();
  }
  close(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
  }

  /** The most hours: what somebody set on this computer. */
  get #most(): string | null {
    return this.#setup.hours() ?? this.#read().own?.hours ?? null;
  }
  get #own(): Word | null {
    return this.#read().own?.said ?? null;
  }

  /** Whether whoever owns this computer lets it work at that moment. */
  readonly #allows = (at: Date): boolean => {
    const own = this.#own;
    return counts(own, at) ? own.takes : this.#within(this.#most, at);
  };
  readonly #takes = (at: Date): boolean => {
    if (!this.#allows(at)) return false;
    const { hours, said } = this.#read();
    return counts(said, at) ? said.takes : this.#within(hours, at);
  };
  /** By the clock of the computer around, when this runs in a space of it. */
  readonly #within = (hours: string | null, at: Date): boolean =>
    within(hours, at, this.#setup.offset());

  get now(): PortalTimes {
    const { hours, said } = this.#read();
    const at = new Date();
    const takes = this.#takes(at);
    const word = [this.#own, said].find((one) => counts(one, at) && one.takes === takes);
    return {
      hours,
      most: this.#most,
      takes,
      by: word == null ? "hours" : "person",
      ...(word?.why === undefined || takes ? {} : { why: word.why }),
      until: next(this.#takes, at),
    };
  }

  /** Why nothing new begins here, when somebody on this computer said so. Null when it may. */
  get closed(): string | null {
    const at = new Date();
    if (this.#allows(at)) return null;
    const back = next(this.#allows, at);
    const rests = counts(this.#own, at);
    const why = rests ? "was told to rest there" : `works only from ${spoken(this.#most!)}`;
    return `${this.#name} ${why}, and only somebody at it changes that. ${back === null ? "Somebody has to start it there." : `It takes work again at ${clockOf(back, this.#setup.offset())}.`}`;
  }

  set(words: string, by: Asker): PortalTimes {
    const hours = hoursOf(words);
    const { own, ...asked } = this.#read();
    if (by === "home") this.#put({ ...(own === undefined ? {} : { own }), hours, said: null });
    else {
      const here = this.#setup.keep(hours) ? null : hours;
      // A start outside the old hours is over with them. A rest that somebody asked for here stays.
      const said = own?.said?.takes === false ? own.said : null;
      this.#put({ ...asked, own: { hours: here, said } });
    }
    return this.now;
  }

  /** It takes work from now on, until the hours change by themselves. Home ends only what it said. */
  begin(by: Asker): PortalTimes {
    const at = new Date();
    if (by === "home") {
      const no = this.closed;
      if (no !== null) throw new Refused(no);
    } else if (!this.#within(this.#most, at)) {
      const until = next((one) => this.#within(this.#most, one), at);
      this.#word("here", { takes: true, until });
    } else this.#word("here", null);
    const { hours } = this.#read();
    const asked = (one: Date) => this.#within(hours, one);
    this.#word("home", asked(at) ? null : { takes: true, until: next(asked, at) });
    return this.now;
  }

  /** It rests until its hours begin the next time, or with `started` until somebody starts it. */
  rest(until: "hours" | "started", by: Asker, why?: string): PortalTimes {
    const at = new Date();
    const { hours } = this.#read();
    const both = (one: Date) => this.#within(hours, one) && this.#within(this.#most, one);
    const more = why === undefined ? {} : { why };
    if (until === "started") this.#word(by, { takes: false, until: null, ...more });
    // What the hours say anyway needs no word of anybody.
    else this.#word(by, both(at) ? { takes: false, until: next(both, at), ...more } : null);
    return this.now;
  }

  #word(by: Asker, said: Word | null): void {
    const now = this.#read();
    this.#put(
      by === "home" ? { ...now, said } : { ...now, own: { hours: now.own?.hours ?? null, said } },
    );
  }

  #put(now: KeptHours): void {
    this.#keep(now);
    this.#look();
  }

  #look(): void {
    const now = JSON.stringify(this.now);
    if (now !== this.#last) {
      this.#last = now;
      this.#changed();
    }
    this.#follow();
  }

  /** At the next change. A computer that slept missed its timer, so it looks each minute at least. */
  #follow(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    const { until } = this.now;
    const left = until === null ? MINUTE : Date.parse(until) - Date.now();
    this.#timer = setTimeout(() => this.#look(), Math.min(Math.max(left, 0) + 50, MINUTE));
    this.#timer.unref();
  }
}
