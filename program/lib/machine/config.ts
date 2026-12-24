import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { doorDefaults, type DoorSettings } from "../contracts/doorSettings.ts";

export interface KindConf {
  readonly disk_mb?: number;
  readonly background: boolean;
  /** A non-empty reason switches the kind off on this machine. */
  readonly refuse?: string;
}

export interface DoorConfig {
  readonly CpuWindowMs: number;
  readonly CpuBusyPercent: number;
  readonly CpuPausePerCore: number;
  readonly PauseDwellMs: number;
  /** Minutes a day a command may cost before the door says so; null: never. */
  readonly recurring_min: number | null;
  readonly DiskResumeMb: number;
  readonly sample_ms: number;
  readonly stale_ms: number;
  readonly reserve_pct: number;
  readonly psi_some_avg10_max: number;
  readonly psi_io_some_avg10_max: number;
  readonly psi_cpu_some_avg10_max: number;
  readonly disk_horizon_min: number;
  readonly disk_min_free_gb: number;
  /** Seconds without any sign of life after which a command is taken for hung and ended. */
  readonly still_s: number;
  /** The longest `sleep` an agent's command may hold; null: no limit. */
  readonly max_sleep_s: number | null;
  /** Why an agent may not open a raw SSH connection; null: it may. */
  readonly no_ssh: string | null;
  /** Why an agent may not open a browser or an app copy of its own; null: it may. */
  readonly no_browser: string | null;
  /** Why tests are off, also in a project that declares no kind for them; null: they are on. */
  readonly no_tests: string | null;
  readonly windows_memory_load_max: number;
  readonly mac_pressure_level_max: number;
  readonly kill_grace_s: number;
  readonly kinds: Readonly<Record<string, KindConf>>;
  /** The person's overlay for kinds a project declares (e.g. a refuse), applied by withProject. */
  readonly personKinds: Readonly<Record<string, Record<string, unknown>>>;
  /** The project file whose kinds were merged in, or null. */
  readonly projectPath: string | null;
}

/** A fault in the door's own settings, readings or executor: stops the action, names what and where. */
export class DoorFault extends Error {
  readonly code: "config" | "os" | "usage";
  constructor(code: "config" | "os" | "usage", message: string) {
    super(message);
    this.code = code;
    this.name = "DoorFault";
  }
}

/** What a job is when nobody says its kind. */
export const UNKNOWN = "command";
const KIND_FIELDS = { disk_mb: "int", background: "bool" } as const;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: Record<string, unknown>) =>
  Object.keys(value).filter((k) => !k.startsWith("_"));

function checkKind(name: string, kind: Record<string, unknown>, where: string, partial: boolean) {
  for (const key of own(kind)) {
    const value = kind[key];
    if (key === "refuse") {
      if (typeof value !== "string" || value.trim() === "") {
        throw new DoorFault(
          "config",
          `${where}: kind ${name} field 'refuse' must be a non-empty reason`,
        );
      }
      continue;
    }
    const type = KIND_FIELDS[key as keyof typeof KIND_FIELDS];
    if (type === undefined) {
      throw new DoorFault(
        "config",
        `${where}: kind ${name} has unknown field ${key} (allowed: ${Object.keys(KIND_FIELDS).join(", ")}, refuse)`,
      );
    }
    if (type === "bool" ? typeof value !== "boolean" : !Number.isInteger(value)) {
      throw new DoorFault(
        "config",
        `${where}: kind ${name} field ${key} must be ${type}, got ${JSON.stringify(value)}`,
      );
    }
    if (type === "int" && (value as number) < 0) {
      throw new DoorFault(
        "config",
        `${where}: kind ${name} field ${key} out of range: ${String(value)}`,
      );
    }
  }
  if (!("background" in kind) && !partial) {
    throw new DoorFault("config", `${where}: kind ${name} is missing background`);
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8"));
  } catch (error) {
    throw new DoorFault("config", `cannot read ${path}: ${(error as Error).message}`);
  }
}

/** Compile the server's effective, policy-locked settings. Project kinds remain repo-local. */
export function loadConfig(settings: DoorSettings = doorDefaults): DoorConfig {
  const both = "server settings (door)";
  const kinds: Record<string, Record<string, unknown>> = {};
  const laterKinds: Record<string, Record<string, unknown>> = {};
  for (const [name, kind] of Object.entries(settings.doorKinds)) {
    const builtin = Object.hasOwn(doorDefaults.doorKinds, name);
    checkKind(name, kind, both, !builtin);
    (builtin ? kinds : laterKinds)[name] = { ...kind };
  }
  for (const name of Object.keys(doorDefaults.doorKinds)) {
    if (!Object.hasOwn(kinds, name)) throw new DoorFault("config", "doorKinds is missing " + name);
  }
  for (const [name, reason] of [
    ["test", settings.doorTestRefusal],
    ["test-full", settings.doorFullTestRefusal],
  ] as const) {
    if (reason !== null) laterKinds[name] = { ...laterKinds[name], refuse: reason };
  }
  if (settings.doorStaleMs <= settings.doorSampleMs)
    throw new DoorFault("config", "doorStaleMs must exceed doorSampleMs");
  return {
    still_s: settings.doorStillSeconds,
    max_sleep_s: settings.doorMaxSleepSeconds,
    no_ssh: settings.doorRemoteShellRefusal,
    no_browser: settings.doorBrowserRefusal,
    no_tests: settings.doorTestRefusal,
    reserve_pct: settings.doorReservePercent,
    psi_some_avg10_max: settings.doorMemoryPressureMax,
    psi_io_some_avg10_max: settings.doorIoPressureMax,
    psi_cpu_some_avg10_max: settings.doorCpuPressureMax,
    disk_min_free_gb: settings.doorDiskMinFreeGb,
    disk_horizon_min: settings.doorDiskHorizonMinutes,
    windows_memory_load_max: settings.doorWindowsMemoryMax,
    mac_pressure_level_max: settings.doorMacPressureMax,
    kill_grace_s: settings.doorKillGraceSeconds,
    CpuWindowMs: settings.doorCpuWindowMs,
    CpuBusyPercent: settings.doorCpuBusyPercent,
    CpuPausePerCore: settings.doorCpuPausePerCore,
    PauseDwellMs: settings.doorPauseDwellMs,
    recurring_min: settings.doorRecurringMinutes,
    DiskResumeMb: settings.doorDiskResumeMb,
    sample_ms: settings.doorSampleMs,
    stale_ms: settings.doorStaleMs,
    kinds: kinds as unknown as Record<string, KindConf>,
    personKinds: laterKinds,
    projectPath: null,
  };
}

const PROJECT = NodePath.join(".interfusion", "project.json"); // The one place any project declares its own kinds; the product names none of them.
const projects = new Map<
  string,
  {
    mtime: number;
    door: Record<string, unknown> | null;
    compiled?: { base: DoorConfig; value: DoorConfig };
  }
>();

function projectFile(cwd: string): string | null {
  for (let dir = NodePath.resolve(cwd); ; dir = NodePath.dirname(dir)) {
    const file = NodePath.join(dir, PROJECT);
    if (NodeFS.existsSync(file)) return file;
    if (NodeFS.existsSync(NodePath.join(dir, ".git")) || NodePath.dirname(dir) === dir) return null;
  }
}

/**
 * The settings for a command run in `cwd`: the door's own, plus the kinds the project declares in its
 * own project file (its door key), plus the person's overlay for those kinds.
 */
export function withProject(cfg: DoorConfig, cwd: string): DoorConfig {
  const file = projectFile(cwd);
  if (file === null) return cfg;
  const mtime = NodeFS.statSync(file).mtimeMs;
  let hit = projects.get(file);
  if (hit?.mtime !== mtime) {
    const doc = readJson(file);
    if (!isRecord(doc)) throw new DoorFault("config", `${file}: must be a JSON object`);
    const door = doc.door;
    if (door !== undefined && !isRecord(door))
      throw new DoorFault("config", `${file}: door must be an object`);
    hit = { mtime, door: door ?? null };
    projects.set(file, hit);
  }
  if (hit.compiled?.base === cfg) return hit.compiled.value;
  const door = hit.door;
  if (door === null) return cfg;
  // The others said what a command is by its words. Nothing reads them now.
  const known = ["kinds", "rules", "no_wrap", "external", "service"];
  const extra = own(door).filter((k) => !known.includes(k));
  if (extra.length > 0)
    throw new DoorFault("config", `${file}: unknown door field(s) ${extra.join(", ")}`);
  const kinds: Record<string, KindConf> = { ...cfg.kinds };
  const declared = door.kinds ?? {};
  if (!isRecord(declared)) throw new DoorFault("config", `${file}: door.kinds must be an object`);
  for (const [name, kind] of Object.entries(declared)) {
    if (!isRecord(kind)) throw new DoorFault("config", `${file}: kind ${name} must be an object`);
    if (name in cfg.kinds)
      throw new DoorFault("config", `${file}: kind ${name} is a built-in kind`);
    checkKind(name, kind, file, false);
    const person = cfg.personKinds[name] ?? {};
    kinds[name] = { ...kind, ...person } as unknown as KindConf;
  }
  const value: DoorConfig = {
    ...cfg,
    kinds,
    projectPath: file,
  };
  hit.compiled = { base: cfg, value };
  return value;
}

export function kindConf(cfg: DoorConfig, kind: string): KindConf {
  const conf = cfg.kinds[kind];
  if (conf === undefined) {
    throw new DoorFault(
      "usage",
      `unknown kind ${kind} (kinds: ${Object.keys(cfg.kinds).sort().join(", ")}; add one in the project settings)`,
    );
  }
  return conf;
}
