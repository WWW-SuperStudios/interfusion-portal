/**
 * The door's memory of finished jobs: one database, so a server start reads only what it needs
 * however long the history is. `jobs/<id>.json` beside it is a live job's own page, which its runner
 * and `interfusion wait --job` read; it goes an hour after the job ended.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { Ended, JobRecord } from "./door.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEEP_DAYS = 30;

/** What the detector reads of a finished job. */
export type RunFacts = Pick<
  JobRecord,
  | "kind"
  | "sig"
  | "state"
  | "exit"
  | "stop_reason"
  | "ran_s"
  | "asked_s"
  | "waited_s"
  | "ended_at"
  | "cpu_s"
  | "busy_pct"
>;

const commandOf = (sig: string | null | undefined) => sig?.split(":").slice(2).join(":") ?? null;
const hasEnded = (rec: JobRecord) => rec.state === "done" || rec.state === "stopped";
const parsed = (rows: ReadonlyArray<Record<string, unknown>>) =>
  rows.map((row) => JSON.parse(row.record as string) as JobRecord);

export class JobRecords {
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly home: string;
  private readonly dir: string;
  private readonly insert: NodeSqlite.StatementSync;
  private swept = 0;
  /** When the door before this one took its last reading, or null when nobody knows. */
  readonly lastSeen: string | null;
  private readonly seenFile: string;

  constructor(home: string) {
    this.home = home;
    this.seenFile = NodePath.join(home, "seen");
    const seen = NodeFS.statSync(this.seenFile, { throwIfNoEntry: false });
    this.lastSeen = seen === undefined ? null : seen.mtime.toISOString();
    if (seen === undefined) {
      NodeFS.mkdirSync(home, { recursive: true });
      NodeFS.writeFileSync(this.seenFile, "");
    }
    this.dir = NodePath.join(home, "jobs");
    NodeFS.mkdirSync(this.dir, { recursive: true });
    this.db = new NodeSqlite.DatabaseSync(NodePath.join(home, "records.sqlite"));
    this.db
      .exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, sig TEXT, command TEXT, class TEXT,
        state TEXT NOT NULL, exit INTEGER, stop_reason TEXT, ran_s REAL, waited_s REAL,
        ended_at TEXT NOT NULL, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_command ON runs (kind, sig, ended_at);
      CREATE INDEX IF NOT EXISTS runs_kind ON runs (kind, ended_at);
      CREATE INDEX IF NOT EXISTS runs_text ON runs (command, ended_at);
      CREATE INDEX IF NOT EXISTS runs_ended ON runs (ended_at);`);
    this.insert = this.db.prepare(
      "INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    if (this.db.prepare("PRAGMA user_version").get()?.user_version === 0) this.takeOver();
    this.db
      .prepare("DELETE FROM runs WHERE ended_at < ?")
      .run(new Date(Date.now() - KEEP_DAYS * DAY).toISOString());
    this.sweep();
  }

  /** The door lives now: what a later one says of jobs that were cut off with it goes by this. */
  seen(): void {
    const now = new Date();
    NodeFS.utimesSync(this.seenFile, now, now);
  }

  /** The page of a live job. A finished one is also kept. */
  write(rec: JobRecord): void {
    const path = NodePath.join(this.dir, `${rec.id}.json`);
    const tmp = `${path}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmp, JSON.stringify(rec, null, 1));
    NodeFS.renameSync(tmp, path);
    if (hasEnded(rec)) this.keep(rec);
    if (Date.now() - this.swept > HOUR) this.sweep();
  }

  get(id: string): JobRecord | null {
    const row = this.db.prepare("SELECT record FROM runs WHERE id = ?").get(id);
    if (row) return JSON.parse(row.record as string) as JobRecord;
    const path = NodePath.join(this.dir, `${id}.json`);
    return NodeFS.existsSync(path) ? this.read(path) : null;
  }

  /** Jobs that waited or ran when the door before this one ended. */
  unfinished(): JobRecord[] {
    const names = this.pages(this.dir);
    // One whose page is gone was finished by somebody else.
    for (const name of NodeFS.readdirSync(this.dir))
      if (name.endsWith(".end") && !names.includes(`${name.slice(0, -4)}.json`))
        this.endRead(name.slice(0, -4));
    return names
      .map((name) => this.read(NodePath.join(this.dir, name)))
      .filter(({ state }) => state !== "unknown" && state !== "done" && state !== "stopped");
  }

  /** Where a runner writes how its job ended when no door is there to hear it. */
  endPath(id: string): string {
    return NodePath.join(this.dir, `${id}.end`);
  }

  end(id: string): Ended | null {
    const path = this.endPath(id);
    if (!NodeFS.existsSync(path)) return null;
    try {
      return JSON.parse(NodeFS.readFileSync(path, "utf8")) as Ended;
    } catch (error) {
      throw new Error(`${path} is unreadable: ${(error as Error).message}`, { cause: error });
    }
  }

  endRead(id: string): void {
    NodeFS.rmSync(this.endPath(id), { force: true });
  }

  /** The finished jobs of one command, newest first. */
  ofCommand(kind: string, sig: string, limit: number): JobRecord[] {
    return parsed(
      this.db
        .prepare(
          "SELECT record FROM runs WHERE kind = ? AND sig = ? ORDER BY ended_at DESC LIMIT ?",
        )
        .all(kind, sig, limit),
    );
  }

  ofKind(kind: string, limit: number): JobRecord[] {
    return parsed(
      this.db
        .prepare("SELECT record FROM runs WHERE kind = ? ORDER BY ended_at DESC LIMIT ?")
        .all(kind, limit),
    );
  }

  kinds(): string[] {
    return this.db
      .prepare("SELECT DISTINCT kind FROM runs")
      .all()
      .map((row) => row.kind as string);
  }

  /** The last day's finished jobs in the order they ended. */
  lastDay(): RunFacts[] {
    return this.db
      .prepare(
        `SELECT kind, sig, state, exit, stop_reason, ran_s, waited_s, ended_at,
           json_extract(record, '$.asked_s') AS asked_s, json_extract(record, '$.cpu_s') AS cpu_s,
           json_extract(record, '$.busy_pct') AS busy_pct
         FROM runs WHERE ended_at > ? ORDER BY ended_at`,
      )
      .all(new Date(Date.now() - DAY).toISOString()) as unknown as RunFacts[];
  }

  close(): void {
    this.db.close();
  }

  private keep(rec: JobRecord): void {
    this.insert.run(
      rec.id,
      rec.kind,
      rec.sig ?? null,
      commandOf(rec.sig),
      null,
      rec.state,
      rec.exit ?? null,
      rec.stop_reason ?? null,
      rec.ran_s ?? null,
      rec.waited_s ?? null,
      rec.ended_at ?? rec.queued_at,
      JSON.stringify(rec),
    );
  }

  private read(path: string): JobRecord {
    try {
      return JSON.parse(NodeFS.readFileSync(path, "utf8")) as JobRecord;
    } catch (error) {
      throw new Error(`job record ${path} is unreadable: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }

  private pages(dir: string): string[] {
    return NodeFS.readdirSync(dir).filter((name) => name.endsWith(".json"));
  }

  /** Takes away the pages of jobs that ended; one its server never saw end is kept as unknown. */
  private sweep(): void {
    const first = this.swept === 0;
    this.swept = Date.now();
    for (const name of this.pages(this.dir)) {
      const path = NodePath.join(this.dir, name);
      const age = Date.now() - NodeFS.statSync(path).mtimeMs;
      if (!first && age < HOUR) continue;
      const rec = this.read(path);
      if (hasEnded(rec) ? age > HOUR : age > DAY) {
        if (!hasEnded(rec)) {
          rec.state = "unknown";
          rec.stop_reason ??= "Interfusion stopped before this job ended";
        }
        this.keep(rec);
        NodeFS.unlinkSync(path);
      }
    }
  }

  /** Once: the records every server before this one kept as files. They stay, in `jobs-files`. */
  private takeOver(): void {
    const names = this.pages(this.dir);
    const open: string[] = [];
    let kept = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const name of names) {
        const rec = this.read(NodePath.join(this.dir, name));
        if (!hasEnded(rec)) {
          open.push(name);
          continue;
        }
        // Older servers filed finished turns under command.
        if (rec.cwd === "" && rec.sig?.startsWith("turn:") && rec.id.startsWith("turn-"))
          rec.kind = "turn";
        this.keep(rec);
        kept += 1;
      }
      const rows = Number(this.db.prepare("SELECT count(*) AS n FROM runs").get()?.n);
      if (rows !== kept)
        throw new Error(`the door's records: ${kept} finished jobs read, ${rows} kept`);
      this.db.exec("PRAGMA user_version = 1; COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (kept === 0) return;
    const files = NodePath.join(this.home, "jobs-files");
    NodeFS.renameSync(this.dir, files);
    NodeFS.mkdirSync(this.dir);
    for (const name of open)
      NodeFS.renameSync(NodePath.join(files, name), NodePath.join(this.dir, name));
    console.warn(
      `[door] ${kept} job records moved into records.sqlite; their files are in ${files}`,
    );
  }
}
