/**
 * What this computer and the person's others had free and what was used, kept through restarts.
 * Each computer keeps its own and is the only one that measures it; home asks the others for what
 * it lacks. A row says the same however often it arrives, so nothing counts twice. What travels is
 * numbers and the ids of chats that belong to whoever asks: no command, no folder, no other chat.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

import { Away } from "./link.ts";
import { APP, type Machine, type Reading } from "./machine.ts";
import { Refused } from "./refused.ts";

export const MINUTE = 60_000;
export const QUARTER = 15 * MINUTE;
export const DAY = 24 * 60 * MINUTE;
/** Two days, so that all of yesterday can still be looked at closely. */
const MINUTES_KEPT = 2 * DAY;
/** The longest month. A month of them is already more points than a graph has room for. */
const QUARTERS_KEPT = 31 * DAY;
/** Days are kept for good: a year of them is smaller than one picture. */
/** Who took most of a day. The others stand together, so a day of a hundred chats stays small. */
const KEPT_WHO = 20;
/** Rows in one answer: a few hundred KB at most, so other questions on the line do not wait. */
const PIECE = 500;
/** Work of nobody the core knows by name. */
export const NOBODY = "none";
/** What was left out of a day that is over. */
export const REST = "rest";

/** Core seconds, the most memory and what was written in MB, and seconds waited for room. */
export type Used = readonly [cpu: number, peakMb: number, writtenMb: number, waited: number];
/** One stretch of time on one computer. Sums over the seconds that were measured in it. */
export interface Row {
  readonly step: number;
  readonly at: number;
  /** Seconds measured. What is missing to the whole stretch was not: it was off or asleep. */
  readonly seconds: number;
  /** Processor in use, as a share of all of it, times seconds; and the highest share. */
  readonly busy: number;
  readonly busyTop: number;
  /** The same for memory. */
  readonly memory: number;
  readonly memoryTop: number;
  /** Seconds in which it could have taken more work, and in which something waited for room. */
  readonly free: number;
  readonly waited: number;
  /** Commands of the door that ended. */
  readonly ran: number;
  /** How it stood at the end of the stretch. */
  readonly diskFreeMb: number;
  readonly diskMb: number;
  readonly cores: number;
  readonly memoryMb: number;
  /** Who used it. Null for a minute, where nobody asks. */
  readonly who: Readonly<Record<string, Used>> | null;
}

const NUMBERS = [
  "seconds",
  "busy",
  "busyTop",
  "memory",
  "memoryTop",
  "free",
  "waited",
  "ran",
  "diskFreeMb",
  "diskMb",
  "cores",
  "memoryMb",
] as const satisfies ReadonlyArray<keyof Row>;
const DDL = `CREATE TABLE IF NOT EXISTS history (
  computer TEXT NOT NULL, step INTEGER NOT NULL, at INTEGER NOT NULL, rev INTEGER NOT NULL,
  ${NUMBERS.map((name) => `${name} REAL NOT NULL`).join(", ")}, who TEXT,
  PRIMARY KEY (computer, step, at)) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS history_new ON history (rev) WHERE rev > 0`;

const amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const ofChat = Schema.String.check(
  Schema.isPattern(/^chat:[\w:-]{1,200}$/, { expected: "a chat" }),
);
const Piece = Schema.Struct({
  /** Another one means its history began anew, so its numbers are asked for from the start. */
  epoch: Schema.String,
  rev: Schema.Int,
  more: Schema.Boolean,
  rows: Schema.Array(
    Schema.Struct({
      step: Schema.Literals([MINUTE, QUARTER, DAY]),
      at: Schema.Int,
      ...(Object.fromEntries(NUMBERS.map((name) => [name, amount])) as Record<
        (typeof NUMBERS)[number],
        typeof amount
      >),
      // It tells of the chats of whoever asks and of nothing else, as `answer` says it.
      who: Schema.NullOr(Schema.Record(ofChat, Schema.Tuple([amount, amount, amount, amount]))),
    }),
  ),
});
export type Piece = typeof Piece.Type;
const readPiece = Schema.decodeUnknownSync(Piece);
export interface Since {
  readonly epoch: string;
  readonly rev: number;
}

/** Where it is written: a table beside others, and a few words by name. */
export interface HistoryShelf {
  readonly beside: (ddl: string) => (sql: string) => NodeSqlite.StatementSync;
  readonly meta: (key: string) => string | null;
  readonly setMeta: (key: string, value: string) => void;
  /** All of it or nothing. One within another belongs to it. */
  readonly change: <A>(work: () => A) => A;
}
/** A file of its own, for Portal without Interfusion. */
export class HistoryFile implements HistoryShelf {
  readonly #db: NodeSqlite.DatabaseSync;
  readonly #ready = new Map<string, NodeSqlite.StatementSync>();
  #within = false;

  constructor(file: string) {
    this.#db = new NodeSqlite.DatabaseSync(file);
    this.#db.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID",
    );
  }
  close(): void {
    this.#db.close();
  }
  #prepare(sql: string): NodeSqlite.StatementSync {
    const ready = this.#ready.get(sql) ?? this.#db.prepare(sql);
    this.#ready.set(sql, ready);
    return ready;
  }
  beside(ddl: string): (sql: string) => NodeSqlite.StatementSync {
    this.#db.exec(ddl);
    return (sql) => this.#prepare(sql);
  }
  meta(key: string): string | null {
    const row = this.#prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row === undefined ? null : (row["value"] as string);
  }
  setMeta(key: string, value: string): void {
    this.#prepare(
      "INSERT INTO meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }
  change<A>(work: () => A): A {
    if (this.#within) return work();
    this.#within = true;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#within = false;
    }
  }
}

/** What the history needs of the person's other computers. */
interface Others {
  /** Those that take work from here and answer now. */
  readonly there: () => ReadonlyArray<string>;
  readonly ask: (computer: string, since: Since) => Promise<unknown>;
}

const round = (value: number) => Math.round(value * 1_000) / 1_000;
/** When the day this moment is in began, where this computer is. */
export const dayOf = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const plus = (a: Used | undefined, b: Used): Used =>
  a === undefined
    ? b
    : [round(a[0] + b[0]), Math.max(a[1], b[1]), round(a[2] + b[2]), round(a[3] + b[3])];
const together = (all: Iterable<readonly [string, Used]>) => {
  const sum: Record<string, Used> = {};
  for (const [who, used] of all) sum[who] = plus(sum[who], used);
  return sum;
};

/** Two parts of one stretch as one, the later one last. */
export function merged(a: Row, b: Row): Row {
  const who =
    a.who === null && b.who === null
      ? null
      : together([...Object.entries(a.who ?? {}), ...Object.entries(b.who ?? {})]);
  return {
    ...b,
    step: a.step,
    at: a.at,
    seconds: round(a.seconds + b.seconds),
    busy: round(a.busy + b.busy),
    busyTop: Math.max(a.busyTop, b.busyTop),
    memory: round(a.memory + b.memory),
    memoryTop: Math.max(a.memoryTop, b.memoryTop),
    free: round(a.free + b.free),
    waited: round(a.waited + b.waited),
    ran: a.ran + b.ran,
    who,
  };
}

export class History {
  readonly #store: HistoryShelf;
  readonly #sql: ReturnType<HistoryShelf["beside"]>;
  readonly #me: string;
  readonly #epoch: string;
  readonly #homeOf: (chatId: string) => string | null;
  readonly #fault: (words: string, cause: unknown) => void;
  /** Two readings further apart than this have a gap between them. */
  readonly #gapMs: () => number;
  readonly #heard = new Set<() => void>();
  /** Why a computer gives no history, as it said. */
  readonly #whyNot = new Map<string, string>();
  readonly #asking = new Set<string>();
  #others: Others | null = null;
  #there: ReadonlySet<string> = new Set();
  /** Whose each chat of another computer is, also for what it takes after its agent has ended. */
  readonly #homes = new Map<string, string>();
  #open: Row | null = null;
  #readAt: number | null = null;

  constructor(input: {
    readonly store: HistoryShelf;
    readonly machine: Machine;
    readonly me: string;
    /** The computer whose chat works here, or null for one of this computer. */
    readonly homeOf: (chatId: string) => string | null;
    readonly fault: (words: string, cause: unknown) => void;
  }) {
    this.#store = input.store;
    this.#me = input.me;
    this.#homeOf = input.homeOf;
    this.#fault = input.fault;
    this.#gapMs = () => input.machine.staleMs;
    this.#sql = this.#store.beside(DDL);
    this.#epoch = this.#store.meta("history:epoch") ?? NodeCrypto.randomUUID();
    this.#store.setMeta("history:epoch", this.#epoch);
    this.#prune();
    input.machine.reads((reading) => this.#add(reading));
  }

  /** Hears when there is something new, a few times a minute at most. */
  listen(heard: () => void): () => void {
    this.#heard.add(heard);
    return () => void this.#heard.delete(heard);
  }

  /** Begins to ask the others for what is missing here: once a minute, and when one is back. */
  follow(others: Others): void {
    this.#others = others;
    this.#askAll();
  }

  /** Somebody came or went. */
  met(): void {
    const there = new Set(this.#others?.there());
    for (const id of there) if (!this.#there.has(id)) void this.#ask(id);
    this.#there = there;
  }

  /** Writes down the minute that is not over yet. Called once, before this core ends. */
  close(): void {
    this.#others = null;
    this.#keep();
  }

  /** A computer that is no longer one of the person's takes its past with it. */
  forget(computer: string): void {
    this.#sql("DELETE FROM history WHERE computer = ?").run(computer);
    this.#store.setMeta(`history:${computer}`, "");
    this.#whyNot.delete(computer);
  }

  whyNot(computer: string): string | null {
    return this.#whyNot.get(computer) ?? null;
  }

  /** The stretches of one length from then on, the oldest first. */
  rows(computer: string, step: number, from: number): Array<Row> {
    return this.#sql(
      "SELECT * FROM history WHERE computer = ? AND step = ? AND at >= ? ORDER BY at",
    )
      .all(computer, step, from)
      .map(rowOf);
  }

  /** How busy this computer was in the last hour, a minute each, in percent. It ends at a gap. */
  get hour(): ReadonlyArray<number> {
    const rows = this.rows(this.#me, MINUTE, Date.now() - 61 * MINUTE).filter(
      ({ seconds }) => seconds > 0,
    );
    const from = rows.findLastIndex(({ at }, n) => n > 0 && at - rows[n - 1]!.at > 2 * MINUTE);
    if ((rows.at(-1)?.at ?? 0) < Date.now() - 3 * MINUTE) return [];
    return rows
      .slice(Math.max(0, from))
      .map(({ busy, seconds }) => Math.round((100 * busy) / seconds));
  }

  /** What another computer of the person's asks for: what is new, with its own chats and no others. */
  answer(home: string, since: Since): Piece {
    const last = this.#rev;
    const from = since.epoch === this.#epoch && since.rev <= last ? since.rev : 0;
    const found = this.#sql(
      "SELECT * FROM history INDEXED BY history_new WHERE rev > 0 AND rev > ? AND computer = ? ORDER BY rev LIMIT ?",
    ).all(from, this.#me, PIECE + 1);
    const piece = found.slice(0, PIECE);
    const mine = `far:${home}:`;
    return {
      epoch: this.#epoch,
      rev: Number(piece.at(-1)?.["rev"] ?? last),
      more: found.length > PIECE,
      rows: piece.map(rowOf).map((row) => ({
        ...row,
        who:
          row.who &&
          together(
            Object.entries(row.who).flatMap(([who, used]) =>
              who.startsWith(mine) ? [[`chat:${who.slice(mine.length)}`, used] as const] : [],
            ),
          ),
      })),
    };
  }

  get #rev(): number {
    return Number(this.#store.meta("history:rev") ?? 0);
  }

  #askAll(): void {
    this.#there = new Set(this.#others?.there());
    for (const id of this.#there) void this.#ask(id);
  }

  /** Asks one computer until nothing is missing, a piece at a time. */
  async #ask(computer: string): Promise<void> {
    if (this.#asking.has(computer)) return;
    this.#asking.add(computer);
    try {
      for (let more = true; more && this.#others !== null;) {
        const kept = this.#store.meta(`history:${computer}`);
        const since = kept ? (JSON.parse(kept) as Since) : { epoch: "", rev: 0 };
        const piece = readPiece(await this.#others.ask(computer, since));
        // It was removed, or this core ended, while it answered.
        if (!this.#others?.there().includes(computer)) return;
        if (piece.more && piece.epoch === since.epoch && piece.rev <= since.rev)
          throw new Error("It sends the same part of its history again and again.");
        this.#store.change(() => {
          for (const row of piece.rows) this.#put(computer, row, 0);
          const { epoch, rev } = piece;
          this.#store.setMeta(`history:${computer}`, JSON.stringify({ epoch, rev }));
        });
        this.#whyNot.delete(computer);
        ({ more } = piece);
        if (piece.rows.length > 0) this.#tell();
      }
    } catch (error) {
      if (error instanceof Away) return;
      const why = (error as Error).message;
      // It asks again in a minute. A person hears of each cause once.
      if (this.#whyNot.get(computer) === why) return;
      this.#whyNot.set(computer, why);
      // A refusal is its answer, and stands in its row. Anything else is a fault.
      if (!(error instanceof Refused))
        this.#fault("What another computer did cannot be read", error);
      this.#tell();
    } finally {
      this.#asking.delete(computer);
    }
  }

  #tell(): void {
    for (const heard of this.#heard) heard();
  }

  #key(who: string | null): string {
    if (who === null) return NOBODY;
    if (who === APP) return APP;
    const home = this.#homeOf(who) ?? this.#homes.get(who) ?? null;
    if (home !== null) this.#homes.set(who, home);
    return home === null ? `chat:${who}` : `far:${home}:${who}`;
  }

  /** Adds one reading to the minute it was made in. */
  #add({ at, room, took, ran }: Reading): void {
    const since = this.#readAt === null ? Infinity : at - this.#readAt;
    this.#readAt = at;
    // After a gap nobody knows what was in between, so it counts as not measured.
    const seconds = since > 0 && since <= this.#gapMs() ? since / 1_000 : 0;
    const { memory, disk } = room;
    const busy = (room.cpu_busy_pct ?? 0) / 100;
    const used = Math.min(1, Math.max(0, 1 - memory.available_mb / memory.total_mb));
    const waits = room.jobs.some(({ state, blocker }) => state === "queued" && blocker !== null);
    // Free is when a new worker would have begun at once and had half the processor or more.
    const free = !waits && busy < 0.5 && memory.free_mem_after_reservations > 0 && disk.pressure.ok;
    const minute = Math.floor(at / MINUTE) * MINUTE;
    if (this.#open !== null && this.#open.at !== minute) {
      this.#keep();
      this.#askAll();
      this.#tell();
    }
    const now: Row = {
      step: MINUTE,
      at: minute,
      seconds,
      busy: busy * seconds,
      busyTop: busy,
      memory: used * seconds,
      memoryTop: used,
      free: free ? seconds : 0,
      waited: waits ? seconds : 0,
      ran,
      diskFreeMb: Math.round(disk.free_mb),
      diskMb: Math.round(disk.total_mb),
      cores: room.cores,
      memoryMb: Math.round(memory.total_mb),
      who: together(
        [...took].map(([who, one]) => [
          this.#key(who),
          [one.seconds, Math.round(one.peakMb), one.writtenMb, one.waits ? seconds : 0],
        ]),
      ),
    };
    this.#open = this.#open === null ? now : merged(this.#open, now);
  }

  /** Writes the open minute into its minute, its quarter and its day, all three or none. */
  #keep(): void {
    const minute = this.#open;
    this.#open = null;
    if (minute === null || (minute.seconds === 0 && minute.ran === 0)) return;
    this.#store.change(() => {
      this.#join({ ...minute, who: null });
      const quarter = Math.floor(minute.at / QUARTER) * QUARTER;
      if (this.#join({ ...minute, step: QUARTER, at: quarter })) this.#prune();
      const day = dayOf(minute.at);
      if (this.#join({ ...minute, step: DAY, at: day })) this.#closeDays(day);
    });
  }

  /** Adds to what is written of this stretch. Says whether it is the first of it. */
  #join(row: Row): boolean {
    const had = this.#sql("SELECT * FROM history WHERE computer = ? AND step = ? AND at = ?").get(
      this.#me,
      row.step,
      row.at,
    );
    this.#write(had === undefined ? row : merged(rowOf(had), row));
    return had === undefined;
  }

  /** Writes one row of this computer under a new number, so the others find what is new. Only its own have one. */
  #write(row: Row): void {
    const rev = this.#rev + 1;
    this.#store.setMeta("history:rev", String(rev));
    this.#put(this.#me, row, rev);
  }

  /** A stretch only ever grows, so an older word on it, as from a backup, never wins. */
  #put(computer: string, row: Row, rev: number): void {
    const names = ["computer", "step", "at", "rev", ...NUMBERS, "who"];
    this.#sql(
      `INSERT INTO history (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})
       ON CONFLICT DO UPDATE SET ${names
         .slice(3)
         .map((name) => `${name} = excluded.${name}`)
         .join(", ")} WHERE excluded.seconds >= seconds`,
    ).run(
      computer,
      row.step,
      row.at,
      rev,
      ...NUMBERS.map((name) => row[name]),
      row.who === null ? null : JSON.stringify(row.who),
    );
  }

  /** Days that are over keep who took most by name, and the others together. */
  #closeDays(today: number): void {
    const days = this.#sql(
      "SELECT * FROM history WHERE computer = ? AND step = ? AND at < ? ORDER BY at DESC LIMIT 1",
    ).all(this.#me, DAY, today);
    for (const row of days.map(rowOf)) {
      const all = Object.entries(row.who ?? {}).toSorted(([, a], [, b]) => b[0] - a[0]);
      if (all.length <= KEPT_WHO + 1) continue;
      const rest = all.slice(KEPT_WHO).map(([, used]) => [REST, used] as const);
      this.#write({ ...row, who: together([...all.slice(0, KEPT_WHO), ...rest]) });
    }
  }

  #prune(): void {
    const old = this.#sql("DELETE FROM history WHERE step = ? AND at < ?");
    old.run(MINUTE, Date.now() - MINUTES_KEPT);
    old.run(QUARTER, Date.now() - QUARTERS_KEPT);
  }
}

const rowOf = (row: Record<string, unknown>): Row => ({
  step: row["step"] as number,
  at: row["at"] as number,
  ...(Object.fromEntries(NUMBERS.map((name) => [name, row[name]])) as Pick<
    Row,
    (typeof NUMBERS)[number]
  >),
  who: row["who"] === null ? null : (JSON.parse(row["who"] as string) as Row["who"]),
});
