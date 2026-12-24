/**
 * The machine door, in-process: a command goes in while its measured size fits the measured room (no
 * fixed slots), and is written down. It ends early only at a deadline its caller gave, or when it
 * shows no sign of life. runner.mjs executes; a runner that vanishes has its process group killed here.
 */
import type { DoorSettings } from "../contracts/doorSettings.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { normCmd, switchedOff, typed } from "./classify.ts";
import { FEW, pct, signatureOf } from "./history.ts";
import { Recurring } from "./recurring.ts";
import {
  type DoorConfig,
  DoorFault,
  kindConf,
  type KindConf,
  loadConfig,
  UNKNOWN,
  withProject,
} from "./config.ts";
import { JobRecords } from "./records.ts";
import { runnerBeside } from "./runnerFile.ts";
import {
  belongs,
  byGroup,
  type Confinement,
  confinementOf,
  type DiskReading,
  executorInfo,
  readDisk,
  type MemoryReading,
  type Pressure,
  processParents,
  type Program,
  readMemory,
  readPrograms,
  runningJobs,
} from "./readings.ts";
import { type DoorJob, type Taken, Takings } from "./takings.ts";

export { DoorFault, loadConfig };

export type JobState = "queued" | "granted" | "running" | "done" | "stopped" | "unknown";
const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** One job record, as the app reads it. */
export interface JobRecord {
  id: string;
  host: string;
  kind: string;
  cmd: ReadonlyArray<string>;
  cwd: string;
  /** Who asked for it, as the app names them. Left out when nobody knows. */
  owner?: string;
  state: JobState;
  runner_pid: number;
  /** When that program started, in ms. */
  runner_at?: number;
  need_mb: number;
  /** The running job that started this one, when it was let in on that job's room. */
  inside?: string;
  disk_need_mb?: number;
  disk_written_mb?: number;
  /** The longest it may run, as its caller said. Null: as long as it lives. */
  deadline_s: number | null;
  /** Why it was declared long. */
  reason?: string;
  queued_at: string;
  granted_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  waited_s: number | null;
  ran_s: number | null;
  exit: number | null;
  stop_reason: string | null;
  blocker: string | null;
  /** What held it last before it was let in. */
  waited_for?: string;
  pid: number | null;
  pgid: number | null;
  unit: string | null;
  left: ReadonlyArray<string | number> | null;
  tail: ReadonlyArray<string> | null;
  cpu_s?: number | null;
  /** How busy the whole computer was while it ran, on average: its time by the clock depends on that. */
  busy_pct?: number;
  peak_mb: number | null;
  /** Seconds into the run at which that peak had shown, but for a tenth. */
  peak_at_s?: number;
  /** Its hard memory limit; null where nothing enforces one. */
  mem_max_mb?: number | null;
  /** Command signature (command + repo + package): the key of its measured history. */
  sig?: string;
  /** Where a declared long job writes what it prints. */
  log?: string;
  /** Longest stretch without output or processor time during the run. */
  quiet_max_s?: number | null;
  /** Seconds of the run in which it only waited for an answer of Interfusion. */
  asked_s?: number;
}

/** Runs kept per command: what its size is read from. */
const KEPT_RUNS = 20;
const KEPT_ALIKE = 200;
/** What any command may use, also when it was let in while the computer has less to give. */
const LEAST_MAX_MB = 512;
/** Two readings of a step's processes, as in runner.mjs: any less can miss work. */
const STILL_MS = 10_000; // Runner.mjs reads every 5 s, and one reading can miss work.
/** For so long a command may still grow, when its own runs do not show its size sooner. */
const GROWS_MS = 60_000; // It ends a promise of room, never a command.
/** The same for one declared long: a render loads for minutes first. */
const LONG_GROWS_MS = 5 * 60_000; // It ends a promise of room, never a command.
/** What becomes of a job when Interfusion stops, and what was to run it stops too. */
const CUT_OFF = "it was cut off when Interfusion stopped";
const NEVER_BEGAN = "it never began: Interfusion stopped first";
/** The last stop for a job declared long: nothing an agent starts holds a computer longer. */
const LONGEST_S = 4 * 3600;
/** Writing so little neither fills a disk nor takes what others were promised. */
const NEXT_TO_NOTHING_MB = 128;

export interface KindRoom {
  /** Derived, never configured: how many more of this kind fit the measured room now (free / need). */
  readonly slots: number;
  readonly in_use: number;
  readonly need_mb: number;
  readonly fits_now: boolean;
}

/** This machine's room now. */
export interface Room {
  readonly host: string;
  readonly platform: string;
  readonly time: string;
  readonly cpu_busy_pct: number | null;
  readonly waiting_per_core: number | null;
  readonly memory: {
    readonly source: string;
    readonly total_mb: number;
    readonly available_mb: number;
    readonly reserve_mb: number;
    readonly reserved_mb: number;
    readonly free_mem_after_reservations: number;
  };
  readonly mem_pressure: Pressure;
  readonly io_pressure: Pressure | null;
  readonly cpu_pressure: Pressure | null;
  readonly cores: number;
  readonly load: number;
  readonly disk: DiskReading;
  readonly kinds: Readonly<Record<string, KindRoom>>;
  readonly jobs: ReadonlyArray<JobRecord & { readonly used_mb: number | null }>;
}

interface Live {
  rec: JobRecord;
  send: (msg: object) => void;
  hears: boolean;
  close: () => void;
  /** This computer never ran this command before. */
  fresh: boolean;
  /** Gives way to steps somebody waits for. */
  yields: boolean;
  slot: boolean;
  reservation: number;
  diskReservation: number;
  usedMb: number;
  /** The readings its `busy_pct` is the average of. */
  busy: { sum: number; times: number };
  /** Its size has shown once it ran this long, so what is promised to it ends then. */
  shownMs: number;
  shownMb: number;
  queuedAt: number;
  /** Since when it neither works nor says anything, as its runner measured. */
  stillSince?: number;
  /** Questions to Interfusion its programs wait on now, and since when. */
  asks: number;
  asksSince: number;
  /** When it was last found alive in a way its runner cannot see. */
  livedAt: number;
  looking?: boolean;
  /** Since when this computer has had what it waits for. */
  roomSince?: number;
  /** Whether a running job started it could not be read yet. */
  unplaced?: true;
  diskBefore?: number;
  admitted?: () => void;
  /** Who asked to be told when it ends. */
  watchers?: Array<(record: JobRecord) => void>;
}

/** What a step asks for, as admission weighs it. */
interface Ask {
  readonly kind: string;
  readonly need: number;
  readonly fresh: boolean;
  readonly yields: boolean;
}
const askOf = ({ rec, fresh, yields }: Live): Ask => ({
  kind: rec.kind,
  need: rec.need_mb,
  fresh,
  yields,
});

/** Whose shell a command runs in, as its environment says: a chat here, or a session outside. */
export interface From {
  readonly chat?: string;
  readonly agent?: "claude" | "codex";
  readonly session?: string;
}

type FromRunner =
  /** An agent outside the app asks what its own agents are asked: may this command run. */
  | { t: "hook"; event: ShellCall }
  | { t: "control"; job: string; action: "stop" }
  /** What the door knows of a job; with `ended`, answered once it has ended. */
  | { t: "record"; job: string; ended?: boolean }
  | {
      t: "admit";
      /** It understands why it is held, and says so to whoever started it. */
      hears?: boolean;
      from?: From;
      /** A job declared long: how many seconds it may run, and why. */
      long?: { seconds: number; reason: string; log: string };
      job: string;
      kind: string | null;
      /** What its past runs are filed under, when its own words differ each time. */
      as?: string | null;
      cmd: string[];
      cwd: string;
      runner_pid: number;
      runner_at?: number;
      confinement: Confinement;
    }
  | { t: "started"; pid: number | null; pgid?: number; unit?: string; cgroup?: string }
  | { t: "mem"; cpu_s?: number; used_mb: number; still_ms: number }
  | { t: "abandon"; why: string }
  | Ended;

/** A runner's last words. */
export interface Ended {
  t: "ended";
  at: string;
  exit: number;
  why: string | null;
  signalled: string | null;
  asked: boolean;
  left: Array<string | number>;
  tail: string[];
  ran_s: number;
  peak_mb: number;
  quiet_max_s: number | null;
}

const now = () => new Date().toISOString();
const since = (at: string | null) =>
  at === null ? "0 s" : `${Math.round((Date.now() - Date.parse(at)) / 1000)} s`;

export interface DoorOptions {
  readonly home: string;
  /** The person's overlay (may not exist yet: then the shipped defaults). */
  readonly settings?: DoorSettings;
  /** Claude Code's config folder, whose permission rules the hook honours. */
  readonly claudeConfigDir: string;
  readonly host?: string;
}

/** What a runner's last words make of the record. */
function ending(rec: JobRecord, msg: Ended): Partial<JobRecord> {
  const reason =
    msg.why ?? (msg.asked ? "door stop" : msg.signalled ? `runner got ${msg.signalled}` : null);
  return {
    state: reason ? "stopped" : "done",
    stop_reason: reason,
    exit: msg.exit,
    ran_s: msg.ran_s,
    left: msg.left,
    tail: msg.tail,
    peak_mb: msg.peak_mb ? Math.max(rec.peak_mb ?? 0, msg.peak_mb) : rec.peak_mb,
    quiet_max_s: msg.quiet_max_s,
  };
}

export class MachineDoor {
  readonly home: string;
  readonly claudeConfigDir: string;
  readonly host: string;
  readonly socketPath: string;
  readonly runnerPath: string;
  private cfg: DoorConfig;
  private readonly live = new Map<string, Live>();
  private readonly pending: Live[] = [];
  private readonly byKind = new Map<string, JobRecord[]>();
  private readonly bySig = new Map<string, JobRecord[]>();
  private readonly records: JobRecords;
  private readonly recurring = new Recurring();
  /** Whose a job is that comes in now, or null when the app does not know. */
  ownerOf: (job: string, from: From) => string | null = () => null;
  /** The programs that wait for connections. A server nobody asks anything is no hung command. */
  serving: () => Promise<ReadonlyArray<number>> = () => Promise.resolve([]);
  /** What costs the most time again and again, the costliest first. */
  recurringNow() {
    return this.recurring.read(this.cfg.recurring_min, now());
  }
  /** Jobs the door before this one let in, which went on without it, with who waits for their end. */
  private readonly left = new Map<
    string,
    { rec: JobRecord; watchers: Live["watchers"] & {}; stopped?: true }
  >();
  private looking = false;
  private server: NodeNet.Server | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Called with every record the door writes (the app's record and room stream). */
  onRecord: (rec: JobRecord) => void = () => {};
  /** Called with every new measure of this computer. */
  onRoom: () => void = () => {};
  /** Called when what this computer has free cannot be read, once a cause. Commands wait meanwhile. */
  onUnread: (words: string) => void = () => {};

  constructor(options: DoorOptions) {
    this.home = options.home;
    this.claudeConfigDir = options.claudeConfigDir;
    this.host = options.host ?? NodeOS.hostname().split(".")[0]!;
    this.cfg = loadConfig(options.settings);
    this.runnerPath = runnerBeside(import.meta.url);
    if (!NodeFS.existsSync(this.runnerPath)) {
      throw new DoorFault("config", `the door's executor is missing: ${this.runnerPath}`);
    }
    NodeFS.mkdirSync(NodePath.join(this.home, "s"), { recursive: true });
    try {
      this.records = new JobRecords(this.home);
    } catch (error) {
      throw new DoorFault("os", (error as Error).message);
    }
    for (const kind of this.records.kinds())
      this.byKind.set(kind, this.records.ofKind(kind, KEPT_ALIKE));
    for (const run of this.records.lastDay()) this.recurring.add(run);
    this.socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\interfusion-door-${process.pid}`
        : NodePath.join(this.home, "s", `${process.pid}.sock`);
  }

  async start(): Promise<void> {
    if (this.server) return;
    for (const rec of this.records.unfinished()) this.left.set(rec.id, { rec, watchers: [] });
    await this.lookAtLeft(true);
    if (process.platform !== "win32" && NodeFS.existsSync(this.socketPath))
      NodeFS.unlinkSync(this.socketPath);
    const server = NodeNet.createServer((conn) => this.serve(conn));
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) =>
        reject(
          new DoorFault("os", `the door cannot listen on ${this.socketPath}: ${error.message}`),
        ),
      );
      server.listen(this.socketPath, () => resolve());
    });
    server.on("error", (error) =>
      console.error(`[door] socket ${this.socketPath} failed: ${error.message}`),
    );
    this.server = server;
    await this.refresh();
    this.startSampler();
    server.unref();
  }

  private startSampler() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!this.refreshing) void this.refresh().then(() => this.pump());
      else if (Date.now() - this.refreshBegan > this.cfg.stale_ms) {
        // A reading that never comes back would hold every command for good. The next tick reads anew.
        this.refreshing = undefined;
        this.unread(new Error("a reading of this computer took too long and was given up"));
      }
      void this.lookAtLeft();
    }, this.cfg.sample_ms);
    this.timer.unref();
  }

  /** Finishes the records of jobs that ended while no door was there, or were cut off with it. */
  private async lookAtLeft(first = false): Promise<void> {
    if (this.left.size === 0 || this.looking) return;
    this.looking = true;
    try {
      // First who lives, then what was written: one that ends in between has written it by then.
      const alive = await runningJobs([...this.left.values()].map(({ rec }) => rec));
      for (const [id, { rec, watchers, stopped }] of this.left) {
        const end = this.records.end(id);
        if (end === null && alive.has(id)) continue;
        if (end !== null) {
          Object.assign(rec, ending(rec, stopped ? { ...end, asked: true } : end));
          rec.started_at ??= new Date(Date.parse(end.at) - end.ran_s * 1000).toISOString();
          rec.ended_at = end.at;
        } else {
          // Its runner went without a word: now, or with the door before this one.
          const at = first ? this.records.lastSeen : now();
          const ran = at === null ? null : Date.parse(at) - Date.parse(rec.started_at ?? at);
          rec.state = "stopped";
          rec.exit = null;
          rec.ran_s = ran === null ? null : Math.max(0, Math.round(ran / 100) / 10);
          rec.ended_at = at ?? now();
          rec.stop_reason = stopped
            ? "door stop"
            : rec.started_at === null
              ? NEVER_BEGAN
              : first
                ? CUT_OFF
                : `runner (pid ${rec.runner_pid}) gone without a final word`;
        }
        this.write(rec);
        this.records.endRead(id);
        this.remember(rec);
        this.left.delete(id);
        for (const tell of watchers) tell(rec);
      }
    } catch (error) {
      this.fault = `the jobs of the door before this one could not be read: ${String(error)}`;
      console.error(`[door] ${this.fault}`);
    } finally {
      this.looking = false;
    }
  }

  close() {
    if (this.live.size) throw new DoorFault("os", "cannot close a door with live jobs");
    if (this.timer) clearInterval(this.timer);
    this.server?.close();
    this.server = null;
    this.records.close();
  }

  runningCommands() {
    return [...this.live.values()]
      .filter(({ rec }) => rec.state !== "queued")
      .map(({ rec }) => rec.id);
  }

  reload(settings: DoorSettings) {
    this.cfg = loadConfig(settings);
    this.sample = undefined;
    if (this.server) {
      this.startSampler();
      void this.refresh().then(() => this.pump());
    }
  }

  get config(): DoorConfig {
    return this.cfg;
  }

  private readonly diskSamples: { at: number; free: number }[] = [];
  private diskWarning: string | null = null;

  private sampleDisk(at: number) {
    const disk = readDisk(this.cfg, this.home);
    const samples = this.diskSamples;
    while (samples.length && at - samples[0]!.at > 60_000) samples.shift();
    const last = samples.at(-1);
    if (!last || at - last.at >= 1000) samples.push({ at, free: disk.free_mb });
    const first = samples[0]!;
    const elapsed = at - first.at;
    const drop = first.free - disk.free_mb;
    const minutes =
      elapsed >= 10_000 && drop > 0
        ? (Math.max(0, disk.free_mb - disk.pressure.max) * elapsed) / (60_000 * drop)
        : Infinity;
    this.diskWarning =
      minutes < this.cfg.disk_horizon_min ? `disk filling: ~${Math.round(minutes)} min left` : null;
    return disk;
  }

  /** What it writes, in MB, by its own runs and else by those of its kind. */
  private diskNeed(sig: string, kind: string, conf: KindConf): number {
    const measured = (rows: JobRecord[]) =>
      rows.flatMap((row) =>
        row.disk_written_mb !== undefined && row.exit === 0 ? [row.disk_written_mb] : [],
      );
    const own = measured(this.runsOf(kind, sig));
    // What the whole computer wrote meanwhile is in each measure: the middle one is nearest to its
    // own, and of a few runs the least.
    if (own.length) return own.length < FEW ? Math.min(...own) : pct(own, 50);
    const alike = measured(this.byKind.get(kind) ?? []).slice(0, KEPT_RUNS);
    return alike.length ? pct(alike, 50) : (conf.disk_mb ?? 0);
  }

  /** The kept runs of one command, newest first; read once, then kept up by `remember`. */
  private runsOf(kind: string, sig: string): JobRecord[] {
    const key = JSON.stringify([kind, sig]);
    const known = this.bySig.get(key);
    if (known) return known;
    const runs = this.records.ofCommand(kind, sig, KEPT_RUNS);
    this.bySig.set(key, runs);
    return runs;
  }

  private remember(rec: JobRecord) {
    const put = (list: JobRecord[], max: number) => {
      list.unshift(rec);
      if (list.length > max) list.length = max;
    };
    const alike = this.byKind.get(rec.kind) ?? [];
    this.byKind.set(rec.kind, alike);
    put(alike, KEPT_ALIKE);
    if (rec.sig) put(this.runsOf(rec.kind, rec.sig), KEPT_RUNS);
    this.recurring.add(rec);
  }

  /**
   * What admission reserves: the usual peak of this command here. Never a guess: 0 for one that never
   * ran, let in one per reading. It is no limit. Peaks from before mem_max_mb was recorded were cut
   * off by one, or counted page cache.
   */
  private needFor(runs: ReadonlyArray<JobRecord>): number {
    // One that ran out of memory needs at least what it had.
    if (runs[0]?.stop_reason === "memory") return runs[0].peak_mb ?? 0;
    const peaks = runs.flatMap((r) => (r.mem_max_mb !== undefined && r.peak_mb ? [r.peak_mb] : []));
    return peaks.length > 0 ? pct(peaks, 50) : 0;
  }

  /** How long a run of this command takes to show its size, twice over. */
  private shownMs(runs: ReadonlyArray<JobRecord>, yields: boolean): number {
    if (runs.length === 0) return yields ? LONG_GROWS_MS : GROWS_MS;
    const shown = runs.map((run) => run.peak_at_s ?? run.ran_s ?? 0);
    return Math.max(GROWS_MS, 2_000 * Math.max(...shown));
  }

  /** Agents and what each takes. They are no jobs of the door. */
  private readonly takings = new Takings();
  /** Called with what each agent took since the last reading. */
  onTaken: (taken: ReadonlyMap<string, Taken>) => void = () => {};
  /** Follows an agent's program and all it starts, until what comes back is called. */
  watch(pid: number, who: string): () => void {
    this.takings.watch(pid, who);
    return () => this.takings.leave(pid);
  }
  private readonly doorJob = (id: string): DoorJob | null => this.job(id);
  /** Memory a process group uses now, in MB, or null before the first reading. */
  usedBy(group: number): number | null {
    return this.sample?.rss.get(group) ?? null;
  }
  private used(rss: Map<number, number>, l: Live) {
    return l.rec.pgid !== null ? (rss.get(l.rec.pgid) ?? 0) : l.usedMb;
  }

  private diskReserved = 0;
  private diskBlock(diskNeed: number | undefined, m: ReturnType<MachineDoor["measure"]>) {
    if (!diskNeed) return null;
    const small = diskNeed <= NEXT_TO_NOTHING_MB;
    if (!small && this.diskWarning !== null) return this.diskWarning;
    const promised = small ? 0 : m.diskReserved;
    return m.disk.free_mb - promised - diskNeed < m.disk.pressure.max
      ? `disk low: ${diskNeed} MiB needed, ${promised} MiB reserved, ${m.disk.free_mb} MiB free, floor ${m.disk.pressure.max} MiB`
      : null;
  }

  private reserved = 0;
  /** When the last command this computer never ran before was let in, and when the last reading began. */
  private freshAt = 0;
  private readingAt = 0;
  private executor = executorInfo();
  private sample:
    | { mem: MemoryReading; disk: DiskReading; rss: Map<number, number>; at: number }
    | undefined;
  private fault: string | undefined;
  private refreshing: Promise<void> | undefined;
  private refreshBegan = 0;

  private ticks: { at: number; idle: number; total: number }[] = [];
  private busy: number | null = null;
  private swapGrowth: number | null = null;
  private sampleCpu(at: number) {
    const cores = NodeOS.cpus();
    if (!cores.length) throw new DoorFault("os", "CPU counters unavailable");
    const idle = cores.reduce((n, c) => n + c.times.idle, 0);
    const total = cores.reduce((n, c) => n + Object.values(c.times).reduce((a, b) => a + b, 0), 0);
    this.ticks.push({ at, idle, total });
    const cutoff = at - this.cfg.CpuWindowMs;
    while (this.ticks.length > 1 && this.ticks[1]!.at <= cutoff) this.ticks.shift();
    const first = this.ticks[0]!;
    this.busy = null;
    if (first.at > cutoff) return;
    if (total <= first.total || idle < first.idle) {
      this.ticks = [];
      throw new DoorFault("os", "CPU counters did not advance");
    }
    this.busy = 100 * (1 - (idle - first.idle) / (total - first.total));
  }
  private shortage: string | null = null;
  private cpuBusy = false;
  private highSince: number | undefined;

  private running() {
    return [...this.live.values()].filter((l) => l.slot && l.rec.state === "running");
  }

  /** It runs, but only waits: maybe for the very step that is held for it. */
  private still(l: Live, at = Date.now()): boolean {
    return l.asks > 0 || (l.stillSince !== undefined && at - l.stillSince >= STILL_MS);
  }

  /** Whether any step was let in that works, so that it will end and give back what it holds. */
  private working(): boolean {
    for (const l of this.live.values())
      if (l.slot && l.rec.state !== "queued" && !this.still(l)) return true;
    return false;
  }

  /** Whether a step may still take what its past runs took. */
  private grows(l: Live, at: number): boolean {
    if (l.rec.started_at === null) return true;
    if (this.still(l, at)) return false;
    return at - Date.parse(l.rec.started_at) < l.shownMs;
  }

  private measuredMb(l: Live, mb: number) {
    const { rec } = l;
    l.usedMb = mb;
    // A tenth more is the same size: a peak that creeps up to the end showed long before.
    if (rec.started_at !== null && (rec.peak_at_s === undefined || mb > 1.1 * l.shownMb)) {
      l.shownMb = mb;
      rec.peak_at_s = Math.round((Date.now() - Date.parse(rec.started_at)) / 100) / 10;
    }
  }

  /**
   * A program of this job asked Interfusion something and waits for the answer. Until what comes back
   * is called, the job holds no room and is not taken for hung, however long the answer takes.
   */
  asking(job: string): () => void {
    const live = this.live.get(job);
    if (live === undefined) return () => {};
    if (live.asks++ === 0) live.asksSince = Date.now();
    return () => {
      if (--live.asks > 0) return;
      live.livedAt = Date.now();
      const asked = (live.livedAt - live.asksSince) / 1000;
      live.rec.asked_s = Math.round(10 * ((live.rec.asked_s ?? 0) + asked)) / 10;
    };
  }

  private hung(l: Live): boolean {
    if (l.asks > 0 || l.stillSince === undefined || l.rec.state !== "running") return false;
    return Date.now() - Math.max(l.stillSince, l.livedAt) >= this.cfg.still_s * 1000;
  }

  /** Ends a job in which nothing lives any more: also no job it started, and no server. */
  private async endHung(live: Live) {
    if (live.looking) return;
    live.looking = true;
    try {
      const parents = await processParents();
      const own = (pid: number) => belongs(pid, live.rec, parents);
      const others = [...this.live.values()].filter((other) => other !== live);
      if (others.some(({ rec }) => own(rec.runner_pid)) || (await this.serving()).some(own))
        live.livedAt = Date.now();
      else if (this.hung(live))
        live.send({ t: "stop", why: "no_progress", seconds: this.cfg.still_s });
    } catch (error) {
      // Nobody knows, so it goes on and is looked at again later.
      live.livedAt = Date.now();
      console.error(`[door] whether job ${live.rec.id} hangs cannot be read: ${String(error)}`);
    } finally {
      live.looking = false;
    }
  }

  /** Counts how busy the computer is now into the average of a command that runs. */
  private busyWith({ rec, busy }: Live) {
    if (this.busy === null || rec.state === "queued") return;
    busy.sum += this.busy;
    rec.busy_pct = Math.round(busy.sum / ++busy.times);
  }

  private pressure(at: number) {
    const { mem } = this.sample!;
    const cfg = this.cfg;
    const load = NodeOS.loadavg()[0]! / NodeOS.availableParallelism();
    const level = process.platform === "darwin" ? mem.mem_pressure.value : 1;
    if (load > cfg.CpuPausePerCore) this.highSince ??= at;
    else this.highSince = undefined;
    this.shortage =
      level === 4 || (level >= 2 && (this.swapGrowth ?? 0) > 0)
        ? "memory pressure"
        : this.highSince !== undefined && at - this.highSince >= cfg.PauseDwellMs
          ? "CPU queue"
          : null;
    this.cpuBusy =
      (this.busy !== null && this.busy >= cfg.CpuBusyPercent) || mem.cpu_pressure?.ok === false;
  }

  private refresh() {
    this.refreshing ??= (async () => {
      const cfg = this.cfg;
      const began = (this.refreshBegan = Date.now());
      try {
        const none: ReadonlyArray<Program> = [];
        const [mem, programs] = await Promise.all([
          readMemory(this.cfg),
          this.takings.active || [...this.live.values()].some((l) => l.rec.pid !== null)
            ? readPrograms()
            : none,
        ]);
        if (cfg !== this.cfg) return;
        const { rss, cpu } = byGroup(programs);
        for (const live of this.live.values()) {
          // A systemd-run client is not the unit. Use the runner’s cgroup measurement.
          if (live.rec.unit || live.rec.pid === null) continue;
          const key = live.rec.pgid ?? -live.rec.pid;
          const seconds = cpu.get(key);
          if (seconds !== undefined) live.rec.cpu_s = Math.max(live.rec.cpu_s ?? 0, seconds);
          const mb = rss.get(key);
          if (mb !== undefined) {
            this.measuredMb(live, mb);
            live.rec.peak_mb = Math.max(live.rec.peak_mb ?? 0, mb);
          }
        }
        const disk = this.sampleDisk(Date.now());
        this.reserved = 0;
        this.diskReserved = 0;
        for (const live of this.live.values()) {
          if (live.rec.state === "queued") continue;
          const grows = this.grows(live, Date.now());
          live.diskReservation = grows ? (live.rec.disk_need_mb ?? 0) : 0;
          this.diskReserved += live.diskReservation;
          if (!live.slot) continue;
          live.reservation = grows ? Math.max(0, live.rec.need_mb - this.used(rss, live)) : 0;
          this.reserved += live.reservation;
        }
        this.sampleCpu(Date.now());
        for (const live of this.live.values()) this.busyWith(live);
        const previousSwap = this.sample?.mem.swap_mb;
        this.swapGrowth =
          previousSwap === undefined || mem.swap_mb === undefined
            ? null
            : Math.max(0, mem.swap_mb - previousSwap);
        this.sample = { mem, rss, disk, at: Date.now() };
        this.records.seen();
        this.readingAt = began;
        this.pressure(Date.now());
        this.fault = undefined;
        if (this.takings.active) {
          const jobs = [...this.live.values(), ...this.left.values()].map(({ rec }) => rec);
          const taken = this.takings.read(programs, jobs, this.doorJob);
          // Its runner reads a unit every 5 s, so a shorter command, or its end, is only known here.
          for (const { rec } of this.live.values())
            if (rec.unit !== null)
              rec.cpu_s = Math.max(rec.cpu_s ?? 0, this.takings.secondsOf(rec.id));
          this.onTaken(taken);
        }
      } catch (error) {
        this.unread(error as Error);
      }
      this.onRoom();
    })().finally(() => {
      if (this.refreshing === mine) this.refreshing = undefined;
    });
    const mine = this.refreshing;
    return this.refreshing;
  }

  private unread(error: Error) {
    const fault = `room unknown: ${error.message}`;
    this.highSince = undefined;
    if (fault === this.fault) return;
    this.fault = fault;
    console.error(`[door] ${fault}`);
    this.onUnread(fault);
  }

  // The synchronous room contract can be queried before the first successful sample.
  // Report the OS counters for display but deny all admission through the pressure blocker.
  private unknownSample() {
    const fault = this.fault ?? "room unknown: awaiting first sample";
    const pressure = { what: fault, ok: false, value: 1, max: 0 };
    return {
      mem: {
        source: fault,
        total_mb: Math.floor(NodeOS.totalmem() / 1048576),
        available_mb: Math.floor(NodeOS.freemem() / 1048576),
        mem_pressure: pressure,
        io_pressure: null,
        cpu_pressure: null,
      },
      disk: { path: this.home, total_mb: 0, free_mb: 0, pressure },
      rss: new Map<number, number>(),
    };
  }

  private measure(): {
    mem: MemoryReading;
    reserve: number;
    reserved: number;
    free: number;
    rss: Map<number, number>;
    disk: DiskReading;
    diskReserved: number;
  } {
    const { mem, disk, rss } = this.sample ?? this.unknownSample();
    const reserve = Math.floor((mem.total_mb * this.cfg.reserve_pct) / 100);
    const reserved = this.reserved;
    return {
      mem,
      reserve,
      reserved,
      free: mem.available_mb - reserve - reserved,
      rss,
      disk,
      diskReserved: this.diskReserved,
    };
  }

  /**
   * Admission: no fixed slots; a job fits while pressure is normal and its need fits the free room.
   * What a new command needs is unknown, so each waits until the one before it was measured.
   */
  private blocker(ask: Ask, m: ReturnType<MachineDoor["measure"]>): string | null {
    if (this.fault) return this.fault;
    // Nothing that works is left to give room back, so one step goes on, whatever the readings say.
    if (!this.working()) return null;
    return this.short(ask, m) ?? this.promisedAway(ask, m);
  }

  /** What this computer is measured to be short of. */
  private short({ yields }: Ask, m: ReturnType<MachineDoor["measure"]>): string | null {
    // A warning alone is common on a Mac in use: the memory sum decides.
    if (this.shortage) return "waiting for room: " + this.shortage;
    for (const p of [m.mem.mem_pressure, m.mem.io_pressure])
      if (p && !p.ok) return `waiting for room: pressure: ${p.what} = ${p.value} (max ${p.max})`;
    // A busy processor is shared by itself. Only what nobody waits for gives way to the rest.
    return yields && this.cpuBusy ? "waiting for room: CPU busy" : null;
  }

  /** What is free but kept for running work, by what its past runs took or because nobody knows yet. */
  private promisedAway(
    { kind, need, fresh, yields }: Ask,
    m: ReturnType<MachineDoor["measure"]>,
  ): string | null {
    const free = m.mem.available_mb - m.reserve - m.reserved;
    // Wait only for room that running work will give back. More than that never comes by waiting.
    if (free < need && free + this.givenBack() >= need) {
      return `waiting for room: memory: ${kind} needs ${need} MB, free ${free} MB = available ${m.mem.available_mb} - reserve ${m.reserve} - reserved ${m.reserved}`;
    }
    if (fresh && this.readingAt <= this.freshAt)
      return "new command: waiting for the one before it to be measured";
    // A long job can stay small for minutes and then take everything: one reading says nothing yet.
    const at = Date.now();
    if (fresh && yields && this.running().some((l) => l.fresh && l.yields && this.grows(l, at)))
      return "new long job: waiting for the one before it, whose size is not known yet";
    return null;
  }

  /**
   * The door doubts itself. A step held while this computer had the room by measure all along, until
   * nothing promised can still show, goes in, one a reading. One that waits for a disk that stays
   * full, or for running steps of which none ended meanwhile, stays. A person hears of both, with
   * why, once a cause.
   */
  private overdue(live: Live, why: string, m: ReturnType<MachineDoor["measure"]>): boolean {
    const { rec } = live;
    const at = Date.now();
    const disk = this.diskBlock(rec.disk_need_mb, { ...m, diskReserved: 0 });
    const room =
      disk === null &&
      m.mem.available_mb - m.reserve >= rec.need_mb &&
      this.short(askOf(live), m) === null;
    if (room) live.roomSince ??= at;
    else delete live.roomSince;
    const from = room
      ? live.roomSince!
      : disk === null
        ? Math.max(live.queuedAt, this.lastEnd)
        : live.queuedAt;
    const patience = room && !live.yields ? GROWS_MS : LONG_GROWS_MS;
    if (at - from < patience) return false;
    if (room && this.readingAt <= this.overdueAt) return false;
    if (room) this.overdueAt = at;
    const holders = [...this.live.values()]
      .filter((l) => l.slot && l.rec.state !== "queued")
      .map((l) => `${l.rec.id} (${l.rec.kind}, ran ${since(l.rec.started_at)})`);
    const cause = room ? why.split(/\d/, 1)[0]! : disk === null ? "short" : "disk";
    if (!this.doubted.has(cause)) {
      this.doubted.add(cause);
      this.onJam(
        `${rec.id} (${rec.kind}) waited ${Math.round((at - live.queuedAt) / 1000)} s ${room ? "for room that was there, so it was let in" : disk === null ? "and nothing that runs has ended meanwhile" : "and the disk has no room for it"}. It waited because: ${why}. Running: ${holders.join(", ") || "nothing"}.`,
      );
    }
    return room;
  }
  private overdueAt = 0;
  /** When a step last gave its room back. */
  private lastEnd = Date.now();
  /** When this computer was last read, or null while it cannot be. */
  get readAt(): number | null {
    return this.fault === undefined ? (this.sample?.at ?? null) : null;
  }
  /** What was told already, by its cause. */
  private readonly doubted = new Set<string>();
  /** Told once for each cause: a step was held that should not have been, or that nothing here can free. */
  onJam: (words: string) => void = () => {};

  /** The memory the running steps hold and what is promised to them. */
  private givenBack(): number {
    let mb = 0;
    for (const live of this.live.values()) if (live.slot) mb += live.usedMb + live.reservation;
    return mb;
  }

  room(): Room {
    const m = this.measure();
    const age = this.sample ? Date.now() - this.sample.at : Infinity;
    const unknown = this.unknown();
    const kinds: Record<string, KindRoom> = {};
    const live = [...this.live.values()];
    const names = [Object.keys(this.cfg.kinds), live.map((l) => l.rec.kind), this.byKind.keys()];
    for (const name of [...new Set(names.flatMap((of) => [...of]))].sort()) {
      const peaks = (this.byKind.get(name) ?? []).slice(0, 50).flatMap((run) => run.peak_mb || []);
      const need = peaks.length < FEW ? 0 : pct(peaks, 50);
      const ask = { kind: name, need, fresh: false, yields: false };
      kinds[name] = {
        slots: unknown
          ? 0
          : need > 0
            ? Math.max(0, Math.floor(m.free / need))
            : NodeOS.availableParallelism(),
        in_use: live.filter((l) => l.slot && l.rec.kind === name).length,
        need_mb: need,
        fits_now: !unknown && this.blocker(ask, m) === null,
      };
    }
    return {
      host: this.host,
      platform: process.platform,
      time: now(),
      cpu_busy_pct: this.busy,
      waiting_per_core:
        process.platform === "win32" ? null : NodeOS.loadavg()[0]! / NodeOS.availableParallelism(),
      memory: {
        source: !this.sample
          ? m.mem.source
          : `${unknown ? unknown + "; last good " : ""}${m.mem.source} (${age} ms ago)`,
        total_mb: m.mem.total_mb,
        available_mb: m.mem.available_mb,
        reserve_mb: m.reserve,
        reserved_mb: m.reserved,
        free_mem_after_reservations: m.free,
      },
      mem_pressure: unknown
        ? { ...m.mem.mem_pressure, ok: false, what: unknown }
        : m.mem.mem_pressure,
      io_pressure: m.mem.io_pressure,
      cpu_pressure: m.mem.cpu_pressure,
      cores: NodeOS.availableParallelism(),
      load: NodeOS.loadavg()[0] ?? 0,
      disk: m.disk,
      kinds,
      jobs: [
        ...[...this.live.values()].map((l) => ({
          ...l.rec,
          used_mb: l.slot ? this.used(m.rss, l) : null,
        })),
        ...[...this.left.values()].map(({ rec }) => ({
          ...rec,
          used_mb: (rec.pgid === null ? undefined : m.rss.get(rec.pgid)) ?? null,
        })),
      ],
    };
  }

  private write(rec: JobRecord) {
    this.records.write(rec);
    this.onRecord(rec);
  }

  /** One job record (live or finished), or null when this machine has none. */
  job(id: string): JobRecord | null {
    return this.live.get(id)?.rec ?? this.records.get(id);
  }

  /** One runner's messages. */
  private serve(conn: NodeNet.Socket) {
    let buf = "";
    let live: Live | null = null;
    const reply = (msg: object) => {
      if (!conn.destroyed) conn.write(`${JSON.stringify(msg)}\n`);
    };
    const end = () => conn.end();
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim() === "") continue;
        let msg: FromRunner;
        try {
          msg = JSON.parse(line) as FromRunner;
        } catch {
          conn.destroy();
          console.error(`[door] a runner sent something that is not JSON: ${line.slice(0, 200)}`);
          return;
        }
        try {
          if (msg.t === "hook") {
            reply({ t: "hook", answer: this.refusal(msg.event) });
            end();
          } else if (msg.t === "control") {
            if (live || msg.action !== "stop") throw new DoorFault("usage", "invalid job control");
            this.stop(msg.job);
            reply({ t: "requested", job: msg.job, action: msg.action });
            end();
          } else if (msg.t === "record") {
            const tell = (record: JobRecord | null) => {
              reply({ t: "record", record });
              end();
            };
            const running = this.live.get(msg.job);
            const went = this.left.get(msg.job);
            if (msg.ended && running) (running.watchers ??= []).push(tell);
            else if (msg.ended && went) went.watchers.push(tell);
            else tell(this.job(msg.job) ?? null);
          } else if (msg.t === "admit") {
            live = this.admit(msg, reply, end);
          } else if (live) this.update(live, msg, reply);
        } catch (error) {
          const fault = error instanceof DoorFault ? error : new DoorFault("os", String(error));
          reply({
            t: "refused",
            code: fault.code === "usage" ? "usage" : "os",
            message: `door: ${fault.message}`,
          });
          end();
        }
      }
    });
    conn.on("error", () => {});
    conn.on("close", () => {
      if (live && this.live.get(live.rec.id) === live) void this.runnerGone(live);
    });
  }

  private admit(
    msg: Extract<FromRunner, { t: "admit" }>,
    reply: (m: object) => void,
    close: () => void,
  ): Live | null {
    if (!JOB_RE.test(msg.job))
      throw new DoorFault("usage", `bad job id ${msg.job} (letters, digits, . _ -; at most 64)`);
    const previous = this.job(msg.job);
    if (
      previous &&
      (this.live.has(msg.job) ||
        // Let through or not, one that has not begun is asked for again by who is to run it.
        previous.started_at !== null ||
        previous.ended_at !== null ||
        previous.runner_pid !== msg.runner_pid ||
        previous.cwd !== msg.cwd ||
        JSON.stringify(previous.cmd) !== JSON.stringify(msg.cmd))
    ) {
      throw new DoorFault("usage", `job ${msg.job} already exists on ${this.host}`);
    }
    // As it was typed: on one line, the text a heredoc carries would read as commands.
    const text = typed(msg.cmd);
    const cfg = withProject(this.cfg, msg.cwd);
    const kind = msg.kind ?? UNKNOWN;
    const conf = kindConf(cfg, kind);
    const sig = signatureOf(msg.as ?? normCmd(msg.cmd), msg.cwd);
    const refuse = (why: string) => {
      reply({ t: "refused", code: "refused", message: `REFUSED: ${why}` });
      return null;
    };
    if (msg.long !== undefined) {
      const { seconds } = msg.long;
      if (!(seconds > 0 && seconds <= LONGEST_S))
        throw new DoorFault("usage", `a long job may run 1 s to ${LONGEST_S / 3600} hours`);
      const off = switchedOff(this.cfg, msg.cwd, text);
      if (off) return refuse(off);
    }
    if (conf.refuse)
      return refuse(
        `kind ${kind} is switched off here: ${conf.refuse} (kinds.${kind}.refuse in server settings)`,
      );
    const ex = this.executor;
    // A runner from an AI's sandbox keeps its command there. The user's systemd manager would start
    // it outside, with every write the sandbox forbids.
    const { confined, foreignPids } = confinementOf(msg.confinement);
    if (!confined && !ex.ready)
      throw new DoorFault("os", `cannot run ${kind} on ${this.host}: ${ex.problem}`);
    const total = this.sample?.mem.total_mb ?? Math.floor(NodeOS.totalmem() / 1048576);
    const usable = total - Math.floor((total * this.cfg.reserve_pct) / 100);
    const runs = this.runsOf(kind, sig);
    // A measured need is real, even above this: then it waits for an empty computer.
    const need = Math.min(this.needFor(runs), usable);
    // Long work gives way to the steps a person or agent is waiting for.
    const yields = msg.long !== undefined;
    // It waited at the door before this one, and so did whoever asked for its end.
    const went = this.left.get(msg.job);
    const owner = went?.rec.owner ?? this.ownerOf(msg.job, msg.from ?? {});
    const rec: JobRecord = {
      id: msg.job,
      host: this.host,
      kind,
      cmd: msg.cmd,
      cwd: msg.cwd,
      ...(owner === null ? {} : { owner }),
      state: "queued",
      runner_pid: msg.runner_pid,
      ...(msg.runner_at === undefined ? {} : { runner_at: msg.runner_at }),
      need_mb: need,
      disk_need_mb: this.diskNeed(sig, kind, conf),
      deadline_s: msg.long?.seconds ?? null,
      ...(msg.long === undefined ? {} : { log: msg.long.log, reason: msg.long.reason }),
      sig,
      queued_at: now(),
      granted_at: null,
      started_at: null,
      ended_at: null,
      waited_s: null,
      ran_s: null,
      exit: null,
      stop_reason: null,
      blocker: null,
      pid: null,
      pgid: null,
      unit: null,
      left: null,
      tail: null,
      cpu_s: null,
      peak_mb: null,
    };
    const live: Live = {
      rec,
      send: reply,
      hears: msg.hears === true,
      close,
      fresh: runs.length === 0,
      yields,
      slot: false,
      reservation: 0,
      diskReservation: 0,
      usedMb: 0,
      busy: { sum: 0, times: 0 },
      shownMs: this.shownMs(runs, yields),
      shownMb: 0,
      queuedAt: Date.now(),
      asks: 0,
      asksSince: 0,
      livedAt: 0,
    };
    this.live.set(rec.id, live);
    if (went !== undefined) {
      live.watchers = went.watchers;
      this.left.delete(rec.id);
    }
    live.admitted = () => {
      // Before the first reading there is nothing to compare with.
      if (this.sample) live.diskBefore = this.sample.disk.free_mb;
      live.diskReservation = rec.disk_need_mb ?? 0;
      this.diskReserved += live.diskReservation;
      // What the computer can give without touching its reserve, not what the command is
      // expected to need: the limit protects the computer from it.
      rec.mem_max_mb =
        ex.kind === "systemd" && !confined
          ? Math.min(usable, Math.max(this.measure().free, need, LEAST_MAX_MB))
          : null;
      this.busyWith(live);
      live.slot = rec.inside === undefined;
      live.reservation = rec.need_mb;
      this.reserved += rec.need_mb;
      if (live.fresh) this.freshAt = Date.now();
      if (rec.blocker !== null) rec.waited_for = rec.blocker;
      rec.blocker = null;
      Object.assign(rec, {
        state: "granted",
        granted_at: now(),
        waited_s: Math.round((Date.now() - live.queuedAt) / 100) / 10,
      });
      this.write(rec);
      const unit = `ifd-${rec.id}.service`;
      const slice = `interfusion_door-${kind.replace(/-/g, "_")}.slice`;
      const uid = process.getuid?.() ?? 0;
      reply({
        t: "granted",
        kind,
        host: this.host,
        limit_s: rec.deadline_s,
        end: this.records.endPath(rec.id),
        kill_grace_s: this.cfg.kill_grace_s,
        background: conf.background,
        yields,
        executor: confined ? "process-group" : ex.kind,
        foreign_pids: foreignPids,
        mem_max_mb: rec.mem_max_mb,
        unit,
        slice,
        cgroup: `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/interfusion_door.slice/${slice}/${unit}`,
      });
    };
    const blocker = this.heldBy(live, this.measure());
    if (blocker === null) live.admitted();
    else {
      this.pending.push(live);
      this.blocked(live, blocker);
      void this.admitInside(live);
    }
    return live;
  }

  /** Why it cannot go in now. */
  private heldBy(live: Live, m: ReturnType<MachineDoor["measure"]>): string | null {
    return (
      this.unknown() ?? this.diskBlock(live.rec.disk_need_mb, m) ?? this.blocker(askOf(live), m)
    );
  }

  /**
   * A command started by a job that already runs here has its room from that job. Queueing it would
   * hold the outer job behind the jobs that wait for it.
   */
  private async admitInside(live: Live) {
    // Those the door before this one let in run on without it, and still start commands.
    const outer = () =>
      [...this.left.values(), ...this.live.values()].flatMap(({ rec }) =>
        rec !== live.rec && rec.pid !== null ? [rec] : [],
      );
    delete live.unplaced;
    if (outer().length === 0) return;
    let parents: Map<number, number> | null;
    try {
      parents = await processParents();
    } catch (error) {
      // Its outer job may wait for it, so the next reading looks again.
      live.unplaced = true;
      console.error(`[door] job ${live.rec.id} stays queued: ${(error as Error).message}`);
      return;
    }
    const inside = outer().findLast((rec) => belongs(live.rec.runner_pid, rec, parents));
    const at = this.pending.indexOf(live);
    if (inside === undefined || at < 0) return;
    this.pending.splice(at, 1);
    live.rec.inside = inside.id;
    live.rec.need_mb = 0;
    live.admitted!();
  }

  private pump() {
    for (const live of this.pending) if (live.unplaced) void this.admitInside(live);
    const unknown = this.unknown();
    const waiting = [...this.pending];
    for (const live of waiting) {
      const m = this.measure();
      const blocker = this.heldBy(live, m);
      if (blocker !== null && (unknown !== undefined || !this.overdue(live, blocker, m)))
        this.blocked(live, blocker);
      else {
        this.pending.splice(this.pending.indexOf(live), 1);
        live.admitted!();
      }
    }
  }

  private unknown() {
    return (
      this.fault ??
      (!this.sample || Date.now() - this.sample.at > this.cfg.stale_ms
        ? "room unknown: stale sample"
        : undefined)
    );
  }

  private blocked({ rec, send, hears }: Live, blocker: string) {
    // Its numbers move with each reading. Only another cause is news.
    const cause = (words: string | null) => words?.replaceAll(/-?\d+/g, "");
    const same = cause(rec.blocker) === cause(blocker);
    rec.blocker = blocker;
    if (same) return;
    this.write(rec);
    if (hears) send({ t: "held", why: blocker });
    console.info(`[door] job ${rec.id} waiting: ${blocker}`);
  }

  private update(live: Live, msg: FromRunner, reply: (m: object) => void) {
    const rec = live.rec;
    if (msg.t === "started") {
      Object.assign(rec, {
        state: "running",
        started_at: now(),
        pid: msg.pid,
        pgid: msg.pgid ?? null,
        unit: msg.unit ?? null,
      });
      this.write(rec);
    } else if (msg.t === "mem") {
      this.measuredMb(live, msg.used_mb);
      live.stillSince = Date.now() - msg.still_ms;
      if (msg.cpu_s !== undefined) rec.cpu_s = Math.max(rec.cpu_s ?? 0, msg.cpu_s);
      if (this.hung(live)) void this.endHung(live);
    } else if (msg.t === "abandon") {
      this.finish(live, { state: "stopped", stop_reason: msg.why, exit: 130 });
    } else if (msg.t === "ended") {
      this.finish(live, ending(rec, msg));
      if (msg.why !== null)
        console.error(`[door] job ${rec.id} was ended after ${rec.ran_s} s: ${msg.why}`);
      if (msg.left.length > 0)
        console.error(`[door] job ${rec.id}: processes outlived the kill: ${msg.left.join(", ")}`);
      reply({ t: "recorded" });
      live.close();
    }
  }

  private finish(live: Live, patch: Partial<JobRecord>) {
    const i = live.rec.state === "queued" ? this.pending.indexOf(live) : -1;
    if (i >= 0) this.pending.splice(i, 1);
    this.live.delete(live.rec.id);
    if (live.diskBefore !== undefined) {
      try {
        const after = readDisk(this.cfg, this.home);
        live.rec.disk_written_mb = Math.max(0, live.diskBefore - after.free_mb);
      } catch (error) {
        this.fault = `disk measurement failed for ${live.rec.id}: ${String(error)}`;
        console.error(this.fault);
      }
    }
    this.reserved -= live.reservation;
    this.diskReserved -= live.diskReservation;
    Object.assign(live.rec, { ended_at: now(), ...patch });
    this.write(live.rec);
    this.remember(live.rec);
    for (const tell of live.watchers ?? []) tell(live.rec);
    if (live.slot) {
      this.lastEnd = Date.now();
      this.pump();
    }
  }

  /** The runner vanished without a final word: kill its tree here, so nothing outlives the job. */
  private async runnerGone(live: Live) {
    const rec = live.rec;
    if (rec.state === "queued") {
      this.finish(live, { state: "stopped", stop_reason: "runner gone while waiting", exit: null });
      return;
    }
    let left: Array<string | number> = [];
    let tree = "in no process group known here";
    if (rec.unit !== null) {
      left = await stopUnit(rec.unit, this.cfg.kill_grace_s);
      tree = `unit ${rec.unit}`;
    } else if (rec.pgid !== null && process.platform !== "win32") {
      left = await killGroup(rec.pgid, this.cfg.kill_grace_s);
      tree = `group ${rec.pgid}`;
    }
    const known = rec.unit !== null || rec.pgid !== null;
    this.finish(live, {
      state: "stopped",
      stop_reason: `runner (pid ${rec.runner_pid}) gone without a final word; ${tree}${!known ? "" : left.length === 0 ? " killed, empty" : ` NOT EMPTY: ${left.join(", ")}`}`,
      left,
    });
    console.error(`[door] job ${rec.id}: ${rec.stop_reason}`);
  }

  /** Stop a live job on this machine; its runner kills the tree and reports. */
  stop(id: string): void {
    const live = this.live.get(id);
    const went = this.left.get(id);
    // Its runner has nobody to hear from, but still ends its whole tree on a signal.
    if (!live && went) {
      went.stopped = true;
      process.kill(went.rec.runner_pid, "SIGTERM");
      return;
    }
    if (!live) throw new DoorFault("usage", `no live job ${id} on ${this.host}`);
    if (live.rec.state === "queued") {
      this.finish(live, { state: "stopped", stop_reason: "door stop", exit: 77 });
      live.send({
        t: "refused",
        code: "refused",
        message: `door: job ${id} stopped before it started`,
      });
      live.close();
      return;
    }
    live.send({ t: "stop" });
  }

  shellArgs(cmd: string): string[] {
    return process.platform === "win32"
      ? [process.env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", cmd]
      : [process.env.SHELL ?? "/bin/sh", "-c", cmd];
  }

  /**
   * Why an agent may not run this, or null: it runs as it was written. A door that cannot decide
   * refuses the call.
   */
  refusal(event: ShellCall): HookAnswer | null {
    const { command, cmd } = (event.tool_input ?? {}) as Record<string, unknown>;
    const given = command ?? cmd;
    // Codex may send the words of a command.
    const text = Array.isArray(given) ? given.join(" ") : given;
    if (!SHELL_TOOL.test(String(event.tool_name ?? "Bash"))) return null;
    if (typeof text !== "string" || text === "") return null;
    const cwd = typeof event.cwd === "string" && event.cwd !== "" ? event.cwd : process.cwd();
    let why: string | null;
    try {
      why = switchedOff(this.cfg, cwd, text);
    } catch (error) {
      why = `cannot decide whether this command may run: ${(error as Error).message}`;
    }
    if (why === null) return null;
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Refused (Interfusion): ${why}`,
      },
    };
  }
}

/** What a shell tool is about to run, as Claude Code and Codex describe it. */
export interface ShellCall {
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
  readonly cwd?: unknown;
}

/** The names Claude Code and Codex give their own shell tools. */
const SHELL_TOOL = /(?:^|__)(?:Bash|shell|local_shell|exec_command|shell_command|unified_exec)$/;

export interface HookAnswer {
  readonly hookSpecificOutput: {
    readonly hookEventName: "PreToolUse";
    readonly permissionDecision: "deny";
    readonly permissionDecisionReason: string;
  };
}

/** Stop a job's unit and check it is gone. Returns what is left; an unreadable state counts. */
async function stopUnit(unit: string, graceS: number): Promise<string[]> {
  const run = async (args: string[]) =>
    (
      await NodeUtil.promisify(NodeChildProcess.execFile)("systemctl", ["--user", ...args], {
        encoding: "utf8",
        timeout: (graceS + 10) * 1000,
      })
    ).stdout;
  const state = async () =>
    (await run(["show", "-p", "LoadState,ActiveState", "--value", unit])).split(/\s+/);
  const gone = ([load, active]: string[]) =>
    load === "not-found" || active === "inactive" || active === "failed";
  try {
    if (gone(await state())) return [];
    await run(["stop", unit]);
    const now = await state();
    if (now[1] === "failed") await run(["reset-failed", unit]);
    return gone(now) ? [] : [`${unit} ${now.join(" ").trim()}`];
  } catch (error) {
    return [`${unit}: ${(error as Error).message}`];
  }
}

async function killGroup(pgid: number, graceS: number): Promise<number[]> {
  const members = async () => {
    const programs = await readPrograms();
    return programs.some(({ group, over }) => group === pgid && !over) ? [pgid] : [];
  };
  for (const [sig, ms] of [
    ["SIGTERM", graceS * 1000],
    ["SIGKILL", 2000],
  ] as const) {
    try {
      process.kill(-pgid, sig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return [];
    }
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if ((await members()).length === 0) return [];
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return members();
}
