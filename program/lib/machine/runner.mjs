// The machine door's executor: door.ts admits, this runs the one command, ends it at its deadline and reports.
// `run --socket S --job ID [--kind K] -- argv`.
// `hook --home H`: an agent hook outside the app, its event on stdin, answered as the app answers its own.
// Exit: the command's; 75 busy; 124 stopped (deadline, no sign of life, memory); 2 usage; 71 OS; 77 refused.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

const EX = { usage: 2, os: 71, busy: 75, limit: 124, refused: 77 };
const say = (msg) => process.stderr.write(`door: ${msg}\n`);
const fail = (code, msg) => {
  say(msg);
  process.exit(code);
};

function parse(argv) {
  const cut = argv.indexOf("--");
  if (cut < 1 || cut === argv.length - 1)
    fail(EX.usage, "usage: runner.mjs run [options] -- argv...");
  const verb = argv[0];
  const opts = {};
  const raw = argv.slice(1, cut);
  if (raw.length % 2) fail(EX.usage, `odd options: ${raw.join(" ")}`);
  for (let i = 0; i < raw.length; i += 2) opts[raw[i]] = raw[i + 1];
  return { verb, opts, cmd: argv.slice(cut + 1) };
}

function groupMembers(pgid) {
  // A zero signal targets the group without enumerating every process on a busy host.
  if (!Number.isSafeInteger(pgid) || pgid <= 0) throw new Error("Missing process group");
  try {
    process.kill(-pgid, 0);
    return [pgid];
  } catch (error) {
    if (error.code === "ESRCH") return [];
    if (error.code !== "EPERM") throw error;
    // macOS answers EPERM when only exited, unreaped processes are left in the group.
    const {
      status,
      stdout,
      error: failed,
    } = NodeChildProcess.spawnSync("ps", ["-A", "-o", "pgid=,pid=,stat="], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 8388608,
    });
    if (failed || status !== 0) return [pgid]; // unknown counts as alive, never as gone
    return stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([group, , stat]) => Number(group) === pgid && !stat?.startsWith("Z"))
      .map(([, pid]) => Number(pid));
  }
}

/** Whose shell this is, by what an agent's program leaves in it. */
const caller = (env) =>
  env.INTERFUSION_CHAT_ID
    ? { chat: env.INTERFUSION_CHAT_ID }
    : env.CLAUDECODE
      ? { agent: "claude", session: env.CLAUDE_CODE_SESSION_ID }
      : env.CODEX_THREAD_ID
        ? { agent: "codex", session: env.CODEX_THREAD_ID }
        : {};

/** This process's Linux namespaces and status: the door compares them with its own (readings.ts). */
const confinement = () =>
  process.platform === "linux"
    ? {
        ns: Object.fromEntries(
          ["pid", "user", "mnt", "net", "ipc"].map((name) => [
            name,
            NodeFS.readlinkSync(`/proc/self/ns/${name}`),
          ]),
        ),
        status: NodeFS.readFileSync("/proc/self/status", "utf8"),
      }
    : null;

/** The door that took over from the one at `socket`, or null while there is none. */
function followed(socket) {
  const directory = NodePath.dirname(socket);
  const pointer = NodePath.join(directory, "server");
  if (process.platform === "win32" || !NodeFS.existsSync(pointer)) return null;
  const next = NodeFS.readFileSync(pointer, "utf8").trim();
  if (next === socket) return null;
  if (NodePath.dirname(next) !== directory || !/^[0-9]+\.sock$/.test(NodePath.basename(next)))
    throw new Error("Invalid replacement door at " + pointer);
  return next;
}

/** The connection to the app's door, or what stands in its place while nobody listens there. */
async function connectDoor(socket) {
  const sock = NodeNet.createConnection(socket);
  const error = await new Promise((resolve) => {
    sock.once("connect", () => resolve(null));
    sock.once("error", resolve);
  });
  if (error === null) return { sock };
  sock.destroy();
  // Interfusion started again since this command was let through.
  if (["ENOENT", "ECONNREFUSED"].includes(error.code)) return { next: followed(socket) };
  throw new Error(`cannot reach the app's door at ${socket}: ${error.message}`);
}

/**
 * The socket of the app whose door keeps its files in `home`, or null when that app is not running.
 * Only then may a command run without a door: it is how a stopped app gets repaired.
 */
export async function liveDoor(home) {
  let socket;
  try {
    socket = NodeFS.readFileSync(NodePath.join(home, "s", "server"), "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const sock = NodeNet.createConnection(socket);
  const error = await new Promise((resolve) => {
    sock.once("connect", () => resolve(null));
    sock.once("error", resolve);
  });
  sock.destroy();
  if (error === null) return socket;
  if (error.code === "ENOENT" || error.code === "ECONNREFUSED") return null;
  throw error;
}

/** What the app's door says to one agent command: a refusal, or null to run it as written. */
export function askDoor(socket, event) {
  return new Promise((resolve, reject) => {
    const sock = NodeNet.createConnection(socket);
    let text = "";
    sock.setEncoding("utf8");
    sock.once("error", reject);
    sock.on("data", (part) => (text += part));
    sock.once("end", () => {
      sock.destroy();
      if (!text.endsWith("\n"))
        return reject(
          Object.assign(new Error("Interfusion closed before it answered"), { closed: socket }),
        );
      try {
        const reply = JSON.parse(text);
        if (reply.t !== "hook") throw new Error(reply.message ?? `the door answered ${text}`);
        resolve(reply.answer);
      } catch (error) {
        reject(error);
      }
    });
    sock.write(`${JSON.stringify({ t: "hook", event })}\n`);
  });
}

/** One hook call from outside the app. A door that cannot decide refuses; an app that is not running says so. */
async function hook(home) {
  // Interfusion's own chats ask their door themselves.
  if (process.env.INTERFUSION_DOOR_INSIDE) return null; // The door's own protocol, not a setting.
  let event;
  // One that closed while it was asked may have another after it. The same one is asked once.
  for (let closed = null; ;) {
    const socket = await liveDoor(home);
    if (socket === null) return null;
    try {
      event ??= JSON.parse(NodeFS.readFileSync(0, "utf8"));
      return await askDoor(socket, event);
    } catch (error) {
      if (error.closed !== undefined && error.closed !== closed) {
        closed = error.closed;
        continue;
      }
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Refused (Interfusion): ${error.message}`,
        },
      };
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** TERM, grace, KILL, verify the group is empty. Returns the pids left. */
async function killGroup(pgid, graceS) {
  for (const [sig, waitMs] of [
    ["SIGTERM", graceS * 1000],
    ["SIGKILL", 2000],
  ]) {
    try {
      process.kill(-pgid, sig);
    } catch (error) {
      if (error.code === "ESRCH") return [];
    }
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      if (groupMembers(pgid).length === 0) return [];
      await sleep(100);
    }
  }
  return groupMembers(pgid);
}

function cpuSeconds(text) {
  const [days, rest] = text.includes("-") ? text.split("-") : ["0", text];
  return rest.split(":").reduce((acc, p) => acc * 60 + Number(p), 0) + Number(days) * 86400;
}

/** The memory of a process group, with the processor time and the ids of it and all it started. */
async function groupReading(pgid) {
  let cpu = 0;
  let rss = 0;
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "ps",
    ["-A", "-o", "pgid=,pid=,ppid=,time=,rss="],
    { timeout: 2000, killSignal: "SIGKILL", maxBuffer: 8388608 },
  );
  const rows = stdout.split("\n").map((line) => line.trim().split(/\s+/));
  const own = new Set();
  // A program it started may lead a group of its own, and so may what that one started.
  for (let before = -1; before !== own.size;) {
    before = own.size;
    for (const [group, pid, parent] of rows)
      if (Number(group) === pgid || own.has(parent)) own.add(pid);
  }
  for (const [group, pid, , time, kb] of rows) {
    if (own.has(pid)) cpu += cpuSeconds(time);
    if (Number(group) === pgid) rss += Number(kb) / 1024;
  }
  return { cpu, key: [...own].sort().join(","), io: 0, mb: Math.round(rss) };
}

/** MB a unit really holds. Its page cache is left out: the kernel takes that back when needed. */
function unitMemory(cgroup) {
  const stat = new Map(
    NodeFS.readFileSync(NodePath.join(cgroup, "memory.stat"), "utf8")
      .split("\n")
      .map((line) => line.split(" ")),
  );
  const of = (name) => Number(stat.get(name));
  return Math.round((of("anon") + of("shmem") + of("kernel") - of("slab_reclaimable")) / 1048576);
}

function cgroupReading(cgroup) {
  try {
    const usec = Number(
      /usage_usec (\d+)/.exec(NodeFS.readFileSync(NodePath.join(cgroup, "cpu.stat"), "utf8"))[1],
    );
    let io = 0;
    const ioFile = NodePath.join(cgroup, "io.stat");
    if (NodeFS.existsSync(ioFile)) {
      for (const m of NodeFS.readFileSync(ioFile, "utf8").matchAll(/[rw]bytes=(\d+)/g))
        io += Number(m[1]);
    }
    return { cpu: usec / 1e6, key: "", io, mb: unitMemory(cgroup) };
  } catch (error) {
    if (error.code === "ENOENT") return null; // the unit is not up yet or already gone
    throw error;
  }
}

const moved = (a, b) =>
  a === null || b === null
    ? a !== b
    : Math.abs(b.cpu - a.cpu) >= 0.05 || b.key !== a.key || b.io !== a.io;

// The door that comes after this one, for a command that heard no grant: whatever the door wrote
// down, this process would have begun it and did not. Once granted, a disconnect is never grounds
// to execute the command again.
function replacement(socket, signal) {
  const directory = NodePath.dirname(socket);
  // Only the app's own door has one after it.
  if (process.platform === "win32" || !NodeFS.existsSync(NodePath.join(directory, "server")))
    return;
  return new Promise((resolve, reject) => {
    const watcher = NodeFS.watch(directory, inspect);
    const abort = () => finish(signal.reason);
    function finish(error, next) {
      watcher.close();
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(next);
    }
    function inspect() {
      try {
        const next = followed(socket);
        if (next !== null) finish(null, next);
      } catch (error) {
        finish(error);
      }
    }
    watcher.once("error", finish);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else inspect();
  });
}

export async function run({ opts, cmd }, context = {}) {
  for (;;) {
    const result = await runOnce({ opts, cmd }, context);
    if (typeof result === "number") return result;
    opts = { ...opts, "--socket": result.socket };
  }
}

async function runOnce({ opts, cmd }, context) {
  const {
    cwd = process.cwd(),
    env: base = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    signal,
    stdin = "inherit",
  } = context;
  const say = (msg) => stderr.write("door: " + msg + "\n");
  const fail = (code, msg) => {
    throw Object.assign(new Error(msg), { exitCode: code });
  };
  const cleanup = [];
  const listen = (name, fn) => {
    if (!context.signals) return;
    process.on(name, fn);
    cleanup.push(() => process.off(name, fn));
  };
  try {
    signal?.throwIfAborted();
    const job = opts["--job"];
    // A step of the app is its own job even when the server inherited a launcher job's kind.
    const held =
      opts["--wait"] === "room"
        ? []
        : (base.INTERFUSION_DOOR_HELD ?? "").split(",").filter(Boolean); // The door's own protocol between a job and the runners its children start, not a setting.
    if (opts["--kind"] && held.some((h) => h.startsWith(`${opts["--kind"]}:`))) {
      // A child of a job that already holds this kind: no second wait.
      const r = NodeChildProcess.spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
      return r.status ?? 137;
    }
    if (!job || !opts["--socket"])
      fail(EX.usage, "usage: runner.mjs run --socket S --job ID [--kind K] -- argv...");

    const door = await connectDoor(opts["--socket"]).catch((error) => fail(EX.os, error.message));
    if (door.next !== undefined) {
      if (door.next === null) say("Interfusion is away. This command begins once it runs again.");
      const next =
        door.next ?? (await replacement(opts["--socket"], signal ?? new AbortController().signal));
      if (!next) fail(EX.os, `cannot reach the app's door at ${opts["--socket"]}`);
      return { socket: next };
    }
    const { sock } = door;
    const disconnect = () => sock.destroy();
    cleanup.push(disconnect);
    let buf = "";
    // Two messages can come at once: the second is kept until somebody asks for it.
    const unread = [];
    const keep = (msg) => void unread.push(msg);
    let onMessage = keep;
    let gone = false;
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) onMessage(JSON.parse(line));
      }
    });
    const send = (msg) => {
      if (!gone) sock.write(`${JSON.stringify(msg)}\n`);
    };
    const next = () =>
      new Promise((resolve, reject) => {
        if (unread.length > 0) return resolve(unread.shift());
        onMessage = (msg) => {
          onMessage = keep;
          resolve(msg);
        };
        sock.once("close", () => reject(new Error("the app's door closed the connection")));
      });
    const lost = (error) => {
      if (!gone) say(`the connection to the app's door failed: ${error.message}`);
      gone = true;
    };
    sock.on("error", lost);
    sock.on("close", () => {
      gone = true;
    });

    const stopFor = { signalled: null, asked: false };
    const handoff = new AbortController();
    const early = (sig) => {
      handoff.abort();
      stopFor.signalled = sig;
      send({ t: "abandon", why: `runner got ${sig} while waiting` });
      sock.end();
    };
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) listen(s, early);
    let cancel = () => early("SIGTERM");
    const abort = () => cancel();
    signal?.addEventListener("abort", abort);
    cleanup.push(() => signal?.removeEventListener("abort", abort));
    signal?.throwIfAborted();

    send({
      t: "admit",
      hears: true,
      from: caller(base),
      ...(opts["--long-s"] === undefined
        ? {}
        : {
            long: {
              seconds: Number(opts["--long-s"]),
              reason: opts["--long-why"],
              log: opts["--long-log"],
            },
          }),
      job,
      kind: opts["--kind"] ?? null,
      as: opts["--as"] ?? null,
      cmd,
      cwd,
      runner_pid: process.pid,
      runner_at: Math.round(performance.timeOrigin),
      confinement: confinement(),
    });

    const answer = async () => {
      for (let held = false; ; held = true) {
        const msg = await next();
        if (msg.t !== "held") {
          if (held && msg.t === "granted") say("it begins now");
          return msg;
        }
        say(`this ${opts["--kind"] ?? "command"} waits. ${msg.why}`);
      }
    };
    const grant = await answer().catch(async (error) => {
      if (stopFor.signalled) fail(EX.limit, "cancelled while waiting");
      const socket = await replacement(
        opts["--socket"],
        signal ? AbortSignal.any([signal, handoff.signal]) : handoff.signal,
      );
      if (!socket) fail(EX.os, error.message);
      return { t: "replacement", socket };
    });
    if (grant.t === "replacement") return { socket: grant.socket };
    if (stopFor.signalled) fail(EX.limit, "cancelled while waiting");
    if (grant.t === "refused") fail(EX[grant.code] ?? EX.refused, grant.message);
    if (grant.t !== "granted") fail(EX.os, `the app's door answered ${JSON.stringify(grant)}`);
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(s, early);

    const env = {
      ...base,
      INTERFUSION_DOOR_JOB: job,
      INTERFUSION_DOOR_HELD: [...held, `${grant.kind}:${job}`].join(","),
      // Vite Task (vp run) starts package scripts in a clean env but passes VP_*; the job must reach them.
      VP_INTERFUSION_DOOR_JOB: job,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.INTERFUSION_DOOR_INSIDE;
    const ex = grant.executor;
    let peak = 0;
    let outOfMemory = false;
    // Only a unit has a hard memory limit, and a command can reach it between two samples.
    const watchMemory = () => {
      if (ex !== "systemd") return;
      try {
        peak = Math.max(peak, unitMemory(grant.cgroup));
      } catch (error) {
        // The unit is not up yet or already gone.
        if (!["ENOENT", "ENODEV"].includes(error.code)) throw error;
      }
    };
    let child;
    let where;
    let reading;
    let killTree;
    let leftOver;
    const { spawn } = NodeChildProcess;
    if (ex === "process-group") {
      const argv =
        process.platform === "darwin" && (grant.background || grant.yields)
          ? ["taskpolicy", ...(grant.background ? ["-b"] : ["-c", "utility"]), ...cmd]
          : grant.yields && process.platform === "linux"
            ? ["nice", "-n", "10", ...cmd]
            : cmd;
      child = spawn(argv[0], argv.slice(1), {
        detached: true,
        env,
        cwd,
        stdio: [stdin, "pipe", "pipe"],
      });
      const pgid = child.pid;
      if (!pgid) {
        await new Promise((_, reject) => child.once("error", reject));
      }
      where = `process group ${pgid}`;
      reading = () => groupReading(pgid);
      killTree = () => killGroup(pgid, grant.kill_grace_s);
      leftOver = () => groupMembers(pgid);
      // Inside a sandbox's own pid namespace these numbers name other processes to the door.
      send(
        grant.foreign_pids ? { t: "started", pid: null } : { t: "started", pid: child.pid, pgid },
      );
    } else if (ex === "systemd") {
      const props = [
        "Type=exec",
        ...(grant.limit_s === null ? [] : [`RuntimeMaxSec=${Math.ceil(grant.limit_s) + 10}`]),
        `MemoryMax=${grant.mem_max_mb}M`,
        // Going over ends the command at once. Swapping instead would slow the whole computer.
        "MemorySwapMax=0",
        "OOMPolicy=kill",
        "KillMode=control-group",
        "Restart=no",
        `TimeoutStopSec=${grant.kill_grace_s}`,
        ...(grant.background || grant.yields ? ["Nice=10"] : []),
        ...(grant.background ? ["IOSchedulingClass=idle"] : []),
      ];
      const argv = [
        "--user",
        "--quiet",
        `--unit=${grant.unit}`,
        `--slice=${grant.slice}`,
        "--wait",
        "--pipe",
        "--same-dir",
      ];
      for (const p of props) argv.push("-p", p);
      for (const [k, v] of Object.entries(env)) {
        if (v !== undefined && !v.includes("\n") && !["_", "SHLVL", "OLDPWD", "PWD"].includes(k))
          argv.push(`--setenv=${k}=${v}`);
      }
      // systemd replaces $NAME and ${NAME} in a unit's arguments before the shell sees them. A
      // doubled $ arrives as one on every version; its flag against this needs 254.
      const literal = cmd.map((word) => word.replaceAll("$", "$$$$"));
      child = spawn("systemd-run", [...argv, "--", ...literal], {
        cwd,
        stdio: [stdin, "pipe", "pipe"],
      });
      where = `unit ${grant.unit}`;
      reading = () => cgroupReading(grant.cgroup);
      killTree = async () => {
        NodeChildProcess.spawnSync("systemctl", ["--user", "stop", grant.unit]);
        return [];
      };
      leftOver = () => {
        const r = NodeChildProcess.spawnSync(
          "systemctl",
          ["--user", "show", "-p", "LoadState,ActiveState,Result", grant.unit],
          {
            encoding: "utf8",
          },
        );
        const { LoadState, ActiveState, Result } = Object.fromEntries(
          r.stdout.split("\n").map((line) => line.split("=")),
        );
        if (ActiveState === "failed") {
          outOfMemory ||= Result === "oom-kill";
          // A failed unit stays listed so its reason can be read here.
          NodeChildProcess.spawnSync("systemctl", ["--user", "reset-failed", grant.unit]);
          return [];
        }
        return LoadState === "not-found" || ActiveState === "inactive"
          ? []
          : [`${grant.unit} ${LoadState} ${ActiveState}`];
      };
      send({
        t: "started",
        pid: child.pid,
        unit: grant.unit,
        cgroup: grant.cgroup,
      });
    } else if (ex === "windows-tree") {
      child = spawn(cmd[0], cmd.slice(1), {
        env,
        cwd,
        stdio: [stdin, "pipe", "pipe"],
        windowsHide: true,
      });
      where = `process tree ${child.pid}`;
      reading = () => null;
      killTree = async () => {
        const r = NodeChildProcess.spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
          encoding: "utf8",
        });
        return r.status === 0 || /not found/i.test(r.stderr)
          ? []
          : [`taskkill: ${r.stderr.trim()}`];
      };
      leftOver = () => [];
      send({ t: "started", pid: child.pid });
    } else {
      fail(EX.os, `unknown executor ${ex}`);
    }

    let lastOut = Date.now();
    const tail = [];
    const pump = (src, dst) =>
      src.on("data", (chunk) => {
        dst.write(chunk);
        lastOut = Date.now();
        for (const line of chunk.toString("utf8").split("\n")) {
          const text = line.trim();
          if (text) {
            tail.push(text.slice(0, 200));
            if (tail.length > 3) tail.shift();
          }
        }
      });
    pump(child.stdout, stdout);
    pump(child.stderr, stderr);

    let sleptMs = 0;
    let why = null;
    let stillS = 0;
    let killing = null;
    const stop = (reason) => {
      if (killing === null) killing = killTree();
      if (reason) why ??= reason;
      return killing;
    };
    onMessage = (msg) => {
      if (msg.t === "stop") {
        // The door ends one that hangs. It knows what this side does not see.
        if (msg.why) stillS = msg.seconds;
        else stopFor.asked = true;
        void stop(msg.why ?? null);
      }
    };
    for (const msg of unread.splice(0)) onMessage(msg);
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      listen(s, () => {
        stopFor.signalled ??= s;
        void stop(null);
      });
    }
    cancel = () => {
      stopFor.signalled = "SIGTERM";
      void stop(null);
    };
    if (signal?.aborted) cancel();
    const exited = new Promise((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
      child.once("error", () => resolve({ code: EX.os, signal: null }));
    });
    child.on("error", (error) => {
      say(`cannot start ${cmd[0]}: ${error.message}`);
    });

    const t0 = Date.now();
    // Only its caller says how long it may run.
    const limitMs = grant.limit_s === null ? Infinity : grant.limit_s * 1000;
    let quietMax = 0;
    let sampling = false;
    let last = null;
    let lastMove = t0;
    let nextRead = t0 + 5000;
    let seen = t0;
    let done = false;
    void exited.then(() => {
      done = true;
    });
    for (;;) {
      await Promise.race([exited, sleep(250)]);
      if (done) break;
      watchMemory();
      const t = Date.now();
      const slept = t - seen;
      seen = t;
      if (killing) continue;
      // The computer slept, and the command with it. That is no time it had.
      if (slept > 5000) {
        sleptMs += slept;
        lastMove += slept;
        lastOut += slept;
      }
      if (t - t0 - sleptMs >= limitMs) void stop("deadline");
      else if (t >= nextRead && !sampling) {
        nextRead = t + 5000;
        sampling = true;
        void Promise.resolve()
          .then(reading)
          .then((now) => {
            if (done) return;
            // Against its last sign of life, so what works a little at a time shows too.
            if (moved(last, now)) {
              lastMove = Date.now();
              last = now;
            }
            if (now) {
              peak = Math.max(peak, now.mb);
              const still_ms = Date.now() - Math.max(lastMove, lastOut);
              send({ t: "mem", used_mb: now.mb, cpu_s: now.cpu, still_ms });
            }
          })
          .catch((error) => say(`job ${job}: process sample failed: ${error.message}`))
          .finally(() => {
            sampling = false;
          });
      }
      if (!sampling) quietMax = Math.max(quietMax, (t - Math.max(lastMove, lastOut)) / 1000);
    }
    const { code, signal: exitSignal } = await exited;
    if (killing) await killing;
    let left = leftOver();
    if (left.length > 0) {
      say(`the command exited but ${where} still had ${left.length} process(es): killing them`);
      killing = null;
      left = await stop(null);
    }
    if (outOfMemory) {
      why ??= "memory";
      peak = Math.max(peak, grant.mem_max_mb);
    }
    const ranS = Math.round((Date.now() - t0 - sleptMs) / 100) / 10;
    const sigNo = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[exitSignal] ?? 0;
    const exit = why ? EX.limit : (code ?? 128 + sigNo);
    const end = {
      t: "ended",
      at: new Date().toISOString(),
      exit,
      why,
      signalled: stopFor.signalled,
      asked: stopFor.asked,
      left,
      tail,
      ran_s: ranS,
      peak_mb: peak,
      quiet_max_s: Math.round(quietMax),
    };
    send(end);
    const tree = `${where}: ${left.length === 0 ? "empty" : `NOT EMPTY (${left.join(", ")})`}`;
    if (why) {
      const what =
        why === "no_progress"
          ? `It hung: for ${stillS} s it said nothing, used no processor time, and nothing it started did. Find what it waits for.`
          : why === "memory"
            ? `It used ${peak} MB and was allowed ${grant.mem_max_mb} MB, all this computer could give. Its next start waits until that much is free. Run it when less is running, or in smaller parts (fewer parallel workers, one package).`
            : `It reached the ${grant.limit_s} s it was given.`;
      stderr.write(
        `STOPPED after ${ranS} s: ${cmd.join(" ").slice(0, 200)}. ${what} Last output: ${tail.join(" | ") || "(none)"}. [${grant.host}, job ${job}; ${tree}]\n`,
      );
    }
    if (left.length > 0) say(`job ${job}: processes outlived the kill: ${tree}`);
    const heard =
      !gone &&
      (await Promise.race([
        next().then(
          () => true,
          () => false,
        ),
        new Promise((resolve) => setTimeout(resolve, 5000, false).unref()),
      ]));
    // Interfusion restarted meanwhile. Its next door reads this and finishes the record.
    if (!heard)
      try {
        NodeFS.writeFileSync(`${grant.end}.tmp`, JSON.stringify(end));
        NodeFS.renameSync(`${grant.end}.tmp`, grant.end);
      } catch (error) {
        say(`job ${job}: how it ended could not be written down: ${error.message}`);
      }
    disconnect();
    return exit;
  } finally {
    for (const release of cleanup) release();
  }
}

if (
  import.meta.main ??
  (process.argv[1] && NodeFS.realpathSync(process.argv[1]) === import.meta.filename)
) {
  const [verb, flag, home] = process.argv.slice(2);
  try {
    if (verb === "hook") {
      // Older setups also name their tool. Both ask the same.
      if (flag !== "--home" || !home) fail(EX.usage, "usage: runner.mjs hook --home FOLDER");
      const answer = await hook(home);
      if (answer) process.stdout.write(JSON.stringify(answer));
    } else {
      const parsed = parse(process.argv.slice(2));
      if (parsed.verb !== "run") fail(EX.usage, "unknown verb " + parsed.verb);
      process.exitCode = await run(parsed, { signals: true });
    }
  } catch (error) {
    fail(error.exitCode ?? EX.os, error.message);
  }
}
