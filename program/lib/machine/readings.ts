/**
 * Live readings of this machine, taken now; no cache, no guess. An unreadable reading throws,
 * naming what and where. macOS: vm_stat reclaimable pages + sysctl pressure. Linux: /proc/meminfo
 * MemAvailable + PSI memory and io `some avg10`. Windows: the OS's GlobalMemoryStatusEx numbers
 * (Node's os.freemem/totalmem read exactly that) and the memory load derived from them.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";

import { type DoorConfig, DoorFault } from "./config.ts";

const MB = 1024 * 1024;

export interface Pressure {
  readonly what: string;
  readonly value: number;
  readonly max: number;
  readonly ok: boolean;
}

export interface MemoryReading {
  readonly swap_mb?: number;
  readonly source: string;
  readonly total_mb: number;
  readonly available_mb: number;
  readonly mem_pressure: Pressure;
  /** Linux only (PSI io); null where the OS has no such reading. */
  readonly io_pressure: Pressure | null;
  /** Linux only (PSI cpu); null where the OS has no such reading. */
  readonly cpu_pressure: Pressure | null;
}

export interface DiskReading {
  readonly path: string;
  readonly total_mb: number;
  readonly free_mb: number;
  readonly pressure: Pressure;
}

/** Compare bytes before rounding for display. */
export function readDisk(cfg: DoorConfig, path: string): DiskReading {
  let st: NodeFS.StatsFs;
  try {
    st = NodeFS.statfsSync(path);
  } catch (error) {
    throw new DoorFault(
      "os",
      `cannot read free disk space at ${path}: ${(error as Error).message}`,
    );
  }
  const total = Math.floor((st.blocks * st.bsize) / MB);
  const free = Math.floor((st.bavail * st.bsize) / MB);
  if (st.blocks <= 0 || st.bsize <= 0) throw new DoorFault("os", `invalid disk size at ${path}`);
  const floor = cfg.disk_min_free_gb * 1e9;
  const ok = st.bavail * st.bsize >= floor;
  return {
    path,
    total_mb: total,
    free_mb: free,
    pressure: {
      what: ok
        ? `free disk MiB at ${path}`
        : `disk low: ${free} MiB free at ${path}, need ${Math.ceil(floor / MB)} MiB`,
      value: free,
      max: Math.ceil(floor / MB),
      ok,
    },
  };
}

async function runOut(file: string, args: ReadonlyArray<string>, what: string): Promise<string> {
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(file, args, {
      encoding: "utf8",
      timeout: 2000,
      killSignal: "SIGKILL",
      maxBuffer: 8 * MB,
    });
    if (!stdout.trim()) throw new Error("empty output");
    return stdout;
  } catch (error) {
    throw new DoorFault("os", `cannot read ${what} (${file}): ${(error as Error).message}`);
  }
}

function psi(path: string): number {
  let line: string;
  try {
    line = NodeFS.readFileSync(path, "utf8").split("\n")[0] ?? "";
  } catch (error) {
    throw new DoorFault("os", `cannot read ${path}: ${(error as Error).message}`);
  }
  const m = /^some .*\bavg10=([\d.]+)/.exec(line);
  if (!m) throw new DoorFault("os", `${path} has no 'some avg10' line: ${line}`);
  return Number(m[1]);
}

export async function readMemory(cfg: DoorConfig): Promise<MemoryReading> {
  if (process.platform === "darwin") {
    const [vm, out, swap] = await Promise.all([
      runOut("/usr/bin/vm_stat", [], "macOS VM pages"),
      runOut("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], "macOS pressure"),
      runOut("/usr/sbin/sysctl", ["-n", "vm.swapusage"], "macOS swap"),
    ]);
    const pressure = Number(out.trim());
    const size = Number(/page size of (\d+) bytes/.exec(vm)?.[1]);
    const pages = (name: string) =>
      Number(new RegExp("^" + name + ":\\s+(\\d+)\\.", "m").exec(vm)?.[1]);
    const available =
      (pages("Pages free") + pages("File-backed pages") + pages("Pages purgeable")) * size;
    const used = Number(/used\s*=\s*([\d.]+)M/.exec(swap)?.[1]);
    if (!Number.isFinite(available) || !Number.isFinite(used) || ![1, 2, 4].includes(pressure))
      throw new DoorFault("os", "invalid vm_stat, VM pressure or vm.swapusage reading");
    return {
      source: "vm_stat free + file-backed + purgeable",
      total_mb: Math.floor(NodeOS.totalmem() / MB),
      available_mb: Math.floor(available / MB),
      swap_mb: used,
      mem_pressure: {
        what: "kern.memorystatus_vm_pressure_level",
        value: pressure!,
        max: cfg.mac_pressure_level_max,
        ok: pressure! <= cfg.mac_pressure_level_max,
      },
      io_pressure: null,
      cpu_pressure: null,
    };
  }
  if (process.platform === "linux") {
    const info = new Map<string, number>();
    try {
      for (const line of NodeFS.readFileSync("/proc/meminfo", "utf8").split("\n")) {
        const m = /^(\w+):\s+(\d+)/.exec(line);
        if (m) info.set(m[1]!, Number(m[2]));
      }
    } catch (error) {
      throw new DoorFault("os", `cannot read /proc/meminfo: ${(error as Error).message}`);
    }
    const total = info.get("MemTotal");
    const available = info.get("MemAvailable");
    if (total === undefined || available === undefined) {
      throw new DoorFault("os", "/proc/meminfo is missing MemTotal or MemAvailable");
    }
    const memAvg = psi("/proc/pressure/memory");
    const ioAvg = psi("/proc/pressure/io");
    const cpuAvg = psi("/proc/pressure/cpu");
    return {
      source: "/proc/meminfo MemAvailable",
      total_mb: Math.floor(total / 1024),
      available_mb: Math.floor(available / 1024),
      mem_pressure: {
        what: "/proc/pressure/memory some avg10",
        value: memAvg,
        max: cfg.psi_some_avg10_max,
        ok: memAvg <= cfg.psi_some_avg10_max,
      },
      io_pressure: {
        what: "/proc/pressure/io some avg10",
        value: ioAvg,
        max: cfg.psi_io_some_avg10_max,
        ok: ioAvg <= cfg.psi_io_some_avg10_max,
      },
      cpu_pressure: {
        what: "/proc/pressure/cpu some avg10",
        value: cpuAvg,
        max: cfg.psi_cpu_some_avg10_max,
        ok: cpuAvg <= cfg.psi_cpu_some_avg10_max,
      },
    };
  }
  if (process.platform === "win32") {
    const total = NodeOS.totalmem();
    const free = NodeOS.freemem();
    if (!(total > 0))
      throw new DoorFault("os", "Windows reported no total memory (GlobalMemoryStatusEx)");
    const load = Math.round(100 * (1 - free / total));
    return {
      source: "GlobalMemoryStatusEx ullAvailPhys (os.freemem)",
      total_mb: Math.floor(total / MB),
      available_mb: Math.floor(free / MB),
      mem_pressure: {
        what: "memory load % (GlobalMemoryStatusEx)",
        value: load,
        max: cfg.windows_memory_load_max,
        ok: load <= cfg.windows_memory_load_max,
      },
      io_pressure: null,
      cpu_pressure: null,
    };
  }
  throw new DoorFault(
    "os",
    `unsupported platform ${process.platform}: the door runs on macOS, Linux and Windows`,
  );
}

/** One program of this computer, as the system lists it. */
export interface Program {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  /** When it began: a number only to compare with that of others here. */
  readonly start: number;
  /** Processor seconds it took itself. */
  readonly own: number;
  /** Those of its ended children that it waited for, and of theirs. Linux only, else 0. */
  readonly reaped: number;
  readonly mb: number;
  /** It ended, and nobody has asked yet how. */
  readonly over: boolean;
}

/** What Linux counts processor time in, on every computer it runs on (USER_HZ). */
const TICKS = 100;
let pageMb: number | null = null;

/** Every program of this computer. Windows has no such list, so none is there (runners report their own). */
export async function readPrograms(): Promise<ReadonlyArray<Program>> {
  if (process.platform === "win32") return [];
  if (process.platform === "linux") {
    pageMb ??= Number(await runOut("getconf", ["PAGESIZE"], "the size of a memory page")) / MB;
    return NodeFS.readdirSync("/proc").flatMap((name) => {
      if (!/^\d+$/.test(name)) return [];
      let line: string;
      try {
        line = NodeFS.readFileSync(`/proc/${name}/stat`, "latin1");
      } catch (error) {
        // It ended since the list was made.
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code!)) return [];
        throw new DoorFault("os", `cannot read program ${name}: ${(error as Error).message}`);
      }
      // Its name stands in brackets and may hold anything, brackets too.
      const said = line.slice(line.lastIndexOf(")") + 2).split(" ");
      const of = (at: number) => Number(said[at]);
      const one = {
        pid: Number(name),
        parent: of(1),
        group: of(2),
        start: of(19),
        own: (of(11) + of(12)) / TICKS,
        reaped: (of(13) + of(14)) / TICKS,
        mb: of(21) * pageMb!,
        over: said[0] === "Z",
      };
      if (![one.parent, one.group, one.start, one.own, one.reaped, one.mb].every(Number.isFinite))
        throw new DoorFault("os", `/proc/${name}/stat cannot be understood: ${line}`);
      return [one];
    });
  }
  const list = await runOut(
    "/usr/bin/env",
    ["LC_ALL=C", "ps", "-A", "-o", "pid=,ppid=,pgid=,rss=,time=,stat=,lstart="],
    "programs",
  );
  return list
    .trim()
    .split("\n")
    .map((row) => {
      const [pid, parent, group, rss, time = "", stat = "", ...began] = row.trim().split(/\s+/);
      const [days, clock] = time.includes("-") ? time.split("-") : ["0", time];
      const one = {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        start: Date.parse(began.join(" ")),
        own: Number(days) * 86400 + clock!.split(":").reduce((n, v) => n * 60 + Number(v), 0),
        reaped: 0,
        mb: Number(rss) / 1024,
        over: stat.startsWith("Z"),
      };
      if (![one.pid, one.parent, one.group, one.start, one.own, one.mb].every(Number.isFinite))
        throw new DoorFault("os", `a row of ps cannot be understood: ${row}`);
      return one;
    });
}

/** Resident MB and processor seconds, per PID (negative key) and per process group. */
export function byGroup(programs: ReadonlyArray<Program>) {
  const rss = new Map<number, number>();
  const cpu = new Map<number, number>();
  for (const { pid, group, mb, own, over } of programs) {
    if (over) continue;
    cpu.set(-pid, own);
    cpu.set(group, (cpu.get(group) ?? 0) + own);
    rss.set(-pid, Math.ceil(mb));
    rss.set(group, (rss.get(group) ?? 0) + Math.floor(mb));
  }
  return { rss, cpu };
}

/** None when this Linux user can run limited transient services, else what is missing. */
export function linuxProblem(): string | null {
  const has = (bin: string) =>
    NodeChildProcess.spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
  if (!has("systemd-run") || !has("systemctl")) return "systemd-run/systemctl not found";
  const user = process.env.USER ?? process.env.LOGNAME ?? "";
  if (!NodeFS.existsSync(`/var/lib/systemd/linger/${user}`)) {
    return `linger is off for ${user} (jobs would die at logout): run \`loginctl enable-linger ${user}\``;
  }
  const uid = process.getuid?.() ?? -1;
  const ctl = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`;
  let controllers: string[];
  try {
    controllers = NodeFS.readFileSync(ctl, "utf8").split(/\s+/);
  } catch (error) {
    return `cannot read ${ctl}: ${(error as Error).message}`;
  }
  return controllers.includes("memory")
    ? null
    : `the memory controller is not delegated to user@${uid}.service (${ctl})`;
}

/** What a runner reports about itself on Linux (runner.mjs); null elsewhere. */
export type Confinement = {
  readonly ns: Readonly<Record<string, string>>;
  readonly status: string;
} | null;

/**
 * Whether a runner sits in a sandbox this server is not in: another namespace, no_new_privs or a
 * seccomp filter. `foreignPids`: its process ids mean nothing here. An unreadable field throws.
 */
export function confinementOf(runner: Confinement): { confined: boolean; foreignPids: boolean } {
  if (process.platform !== "linux") return { confined: false, foreignPids: false };
  if (!runner?.ns?.pid || typeof runner.status !== "string")
    throw new DoorFault("usage", "the runner did not say what confines it");
  const field = (status: string, name: string) => {
    const value = new RegExp(`^${name}:\\s*(\\d+)`, "m").exec(status)?.[1];
    if (value === undefined) throw new DoorFault("os", `/proc/self/status has no ${name}`);
    return value;
  };
  const own = NodeFS.readFileSync("/proc/self/status", "utf8");
  const differs = (name: string) =>
    runner.ns[name] !== NodeFS.readlinkSync(`/proc/self/ns/${name}`);
  return {
    foreignPids: differs("pid"),
    confined:
      Object.keys(runner.ns).some(differs) ||
      ["NoNewPrivs", "Seccomp"].some((name) => field(runner.status, name) !== field(own, name)),
  };
}

export type ExecutorKind = "process-group" | "systemd" | "windows-tree";

export function executorInfo(): {
  readonly kind: ExecutorKind;
  readonly ready: boolean;
  readonly problem: string | null;
} {
  if (process.platform === "linux") {
    const problem = linuxProblem();
    return { kind: "systemd", ready: problem === null, problem };
  }
  if (process.platform === "win32") return { kind: "windows-tree", ready: true, problem: null };
  return { kind: "process-group", ready: true, problem: null };
}

/** Every process's parent, or null where this OS has no such list (Windows). */
export async function processParents(): Promise<Map<number, number> | null> {
  if (process.platform === "win32") return null;
  const rows = await runOut("ps", ["-A", "-o", "pid=,ppid="], "process parents");
  return new Map(
    rows
      .trim()
      .split("\n")
      .map((row) => row.trim().split(/\s+/).map(Number) as [number, number]),
  );
}

/**
 * Whether a program is of a job: the job's own program started it, or it is in the job's unit, whose
 * programs the system starts.
 */
export function belongs(
  pid: number,
  job: { readonly pid: number | null; readonly unit: string | null },
  parents: ReadonlyMap<number, number> | null,
): boolean {
  if (job.unit !== null && unitOf(pid) === job.unit) return true;
  if (job.pid === null || parents === null) return false;
  const seen = new Set<number>();
  for (let at = pid; at > 1 && !seen.has(at); at = parents.get(at) ?? 0) {
    if (at === job.pid) return true;
    seen.add(at);
  }
  return false;
}

/** The innermost unit of the system a program is in, or null for one that is gone. */
function unitOf(pid: number): string | null {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split("/").at(-1) ?? null;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code!)) return null;
    throw error;
  }
}

/** Two clocks of one computer may disagree by so much on when a program started. */
const SAME_START_MS = 5_000; // `ps` says it in whole seconds, Linux from the boot on.

/**
 * Which of these jobs still has its runner: the program of that number that also started when it
 * did, since the number alone could be another program's by now.
 */
export async function runningJobs(
  jobs: ReadonlyArray<{
    readonly id: string;
    readonly runner_pid: number;
    readonly runner_at?: number;
  }>,
): Promise<Set<string>> {
  const rows =
    process.platform === "win32"
      ? await runOut(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process | % { \"$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))\" }",
          ],
          "running programs",
        )
      : await runOut(
          "/usr/bin/env",
          ["LC_ALL=C", "ps", "-A", "-o", "pid=,lstart="],
          "running programs",
        );
  const began = new Map(
    rows
      .trim()
      .split("\n")
      .map((row) => {
        const [, pid, at] = /^\s*(\d+)\s+(.+?)\s*$/.exec(row)!;
        return [Number(pid), Date.parse(at!)] as const;
      }),
  );
  const same = ({ runner_pid, runner_at }: (typeof jobs)[number]) => {
    const at = began.get(runner_pid);
    // One from a door before this rule said no time.
    return at !== undefined && Math.abs(at - (runner_at ?? at)) <= SAME_START_MS;
  };
  return new Set(jobs.filter(same).map(({ id }) => id));
}
