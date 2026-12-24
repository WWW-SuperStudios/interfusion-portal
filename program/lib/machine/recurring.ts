/**
 * What the door's own records say again and again: a command that waits longer than it runs, got
 * slower, keeps being ended early, or takes a large part of the day. One finding per
 * command, with what it cost, so a lead can fix the cause instead of living with it.
 */
import type { RunFacts } from "./records.ts";
import { pct } from "./history.ts";

const HOUR = 3_600_000;
const HOURS = 24;
/** Runs compared for "slower": the newest against the ones before them. */
const NEWEST = 5;
/** A run that takes this much longer is one somebody waits for. Less is not felt, however often. */
const FELT_S = 1; // From about a second a person notices a wait (Nielsen, 1993).
/** Below this the computer had a core free whenever a command asked, so its time by the clock is its own. */
const CALM_PCT = 50; // A share of the processor, no time.
/** What was told stays told until it costs less than half of what made it worth a word. */
const STILL_SO = 0.5; // A share, no time: a cost near the line does not come and go.

/** So often in a row is no accident. */
const IN_A_ROW = 2;

export type RecurringCause = "stopped" | "waits" | "slower" | "often";

export interface Finding {
  readonly key: string;
  readonly cause: RecurringCause;
  /** The repository it runs in, as commands are filed under it, or null outside of one. */
  readonly repo: string | null;
  /** Minutes it cost in the last day. */
  readonly minutes: number;
  readonly line: string;
  readonly since: string;
}

interface Tally {
  readonly name: string;
  readonly repo: string | null;
  readonly hours: Map<number, { runs: number; ran: number; waited: number }>;
  /** Newest first. */
  readonly last: {
    readonly ran: number;
    /** Processor seconds: what it did, however busy the computer was. Null when they were not measured. */
    readonly work: number | null;
    readonly calm: boolean;
    readonly stopped: string | null;
  }[];
}

const spent = (seconds: number) =>
  seconds < 60 ? `${Math.round(seconds * 10) / 10} s` : `${Math.round(seconds / 60)} min`;
/** `repo:package:command` as a person would say it, and its repository. */
const nameOf = (sig: string) => {
  const [first, , ...command] = sig.split(":");
  const repo = first === "-" ? null : first!;
  return {
    repo,
    name: `\`${command.join(":").slice(0, 120)}\`${repo === null ? "" : ` in ${repo}`}`,
  };
};

export class Recurring {
  private readonly tallies = new Map<string, Tally>();
  private readonly found = new Map<string, Finding>();

  add(rec: RunFacts): void {
    if (!rec.sig || !rec.ended_at) return;
    // Waiting for an answer of Interfusion is the time of other work.
    const ran = Math.max(0, (rec.ran_s ?? 0) - (rec.asked_s ?? 0));
    const key = JSON.stringify([rec.kind, rec.sig]);
    let tally = this.tallies.get(key);
    if (!tally) this.tallies.set(key, (tally = { ...nameOf(rec.sig), hours: new Map(), last: [] }));
    const hour = Math.floor(Date.parse(rec.ended_at) / HOUR);
    const of = tally.hours.get(hour) ?? { runs: 0, ran: 0, waited: 0 };
    of.runs += 1;
    of.ran += ran;
    of.waited += rec.waited_s ?? 0;
    tally.hours.set(hour, of);
    const early = rec.stop_reason === "deadline" || rec.stop_reason === "no_progress";
    if (early || (rec.state === "done" && rec.exit === 0)) {
      tally.last.unshift({
        ran,
        work: rec.cpu_s ?? null,
        calm: typeof rec.busy_pct === "number" && rec.busy_pct < CALM_PCT,
        stopped: early ? rec.stop_reason : null,
      });
      if (tally.last.length > 4 * NEWEST) tally.last.length = 4 * NEWEST;
    }
  }

  /** What holds over the last day, costliest first. `minutes`: what is worth a word; null: nothing. */
  read(minutes: number | null, at: string): Finding[] {
    const oldest = Math.floor(Date.parse(at) / HOUR) - HOURS;
    for (const [key, tally] of this.tallies) {
      for (const hour of tally.hours.keys()) if (hour <= oldest) tally.hours.delete(hour);
      const before = this.found.get(key);
      const next = this.judge(key, tally, minutes, at, before?.cause);
      if (next === null) this.found.delete(key);
      else if (before?.cause !== next.cause || next.minutes >= 2 * before.minutes)
        this.found.set(key, before?.cause === next.cause ? { ...next, since: before.since } : next);
      if (tally.hours.size === 0) this.tallies.delete(key);
    }
    return [...this.found.values()].sort((a, b) => b.minutes - a.minutes);
  }

  /** The cause that holds now. The one that was told is looked at first, and kept more easily. */
  private judge(
    key: string,
    tally: Tally,
    minutes: number | null,
    at: string,
    told: RecurringCause | undefined,
  ): Finding | null {
    if (minutes === null) return null;
    let runs = 0;
    let ran = 0;
    let waited = 0;
    for (const hour of tally.hours.values()) {
      runs += hour.runs;
      ran += hour.ran;
      waited += hour.waited;
    }
    const say = (cause: RecurringCause, seconds: number, line: string): Finding => ({
      key: `${cause}:${key}`,
      cause,
      repo: tally.repo,
      minutes: Math.round(seconds / 60),
      line: `${tally.name} ${line}`,
      since: at,
    });
    const cut = tally.last.slice(0, IN_A_ROW);
    if (runs >= IN_A_ROW && cut.length === IN_A_ROW && cut.every((run) => run.stopped))
      return say(
        "stopped",
        cut.reduce((sum, run) => sum + run.ran, 0),
        `was ended early ${IN_A_ROW} times in a row (${cut[0]!.stopped === "deadline" ? "it reached the time it was given" : "it hung"}). Find what it hangs on before it runs again.`,
      );
    /** How much one run costs now, and did before. Null when too few of them can be compared. */
    const compared = (of: ReadonlyArray<number>) =>
      of.length < 2 * NEWEST
        ? null
        : { is: pct(of.slice(0, NEWEST), 50), was: pct(of.slice(NEWEST), 50) };
    const grew = (of: ReturnType<typeof compared>, part: number) =>
      of !== null && of.is >= 2 * part * of.was && of.is - of.was >= FELT_S;
    const costs = {
      waits: (part: number, least: number) =>
        waited >= least && waited > part * ran
          ? say(
              "waits",
              waited,
              `waited ${spent(waited)} in a day to run ${spent(ran)} (${runs} runs). Find what holds it up.`,
            )
          : null,
      slower: (part: number, least: number) => {
        // By the clock the same command takes many times as long on a busy computer, and that is not
        // its doing. So what counts is the work it does, and the clock only while the computer was calm.
        const work = compared(tally.last.flatMap((run) => run.work ?? []));
        const clock = compared(tally.last.flatMap((run) => (run.calm ? run.ran : [])));
        const by = grew(work, part) ? work! : grew(clock, part) ? clock! : null;
        if (by === null) return null;
        const more = (by.is - by.was) * runs;
        const of = by === work ? " of processor time" : " on a calm computer";
        return more >= least
          ? say(
              "slower",
              more,
              `now takes ${spent(by.is)}${of}, and took ${spent(by.was)} before: ${spent(more)} more in a day (${runs} runs). Find what changed.`,
            )
          : null;
      },
      often: (_: number, least: number) =>
        runs > 1 && ran >= 3 * least
          ? say(
              "often",
              ran,
              `took ${spent(ran)} in a day (${runs} runs, ${spent(ran / runs)} each). See whether it can run less often, reuse its last result or be faster.`,
            )
          : null,
    };
    const least = minutes * 60;
    return (
      (told === undefined || told === "stopped" ? null : costs[told](STILL_SO, STILL_SO * least)) ??
      costs.waits(1, least) ??
      costs.slower(1, least) ??
      costs.often(1, least)
    );
  }
}
