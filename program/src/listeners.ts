/** The programs of this computer, and which of them wait for connections. */
import * as NodeChildProcess from "node:child_process";

export interface Program {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
}
export interface Listener {
  readonly pid: number;
  readonly name: string;
  readonly port: number;
}

const said = (command: string, args: ReadonlyArray<string>, fine: ReadonlyArray<number> = [0]) =>
  new Promise<string>((ok, fail) => {
    // 64 MB of output of ps or lsof; Node would stop reading after 1 MB.
    // A short question to the system about its own programs, over in a moment.
    NodeChildProcess.execFile(command, args, { maxBuffer: 1 << 26 }, (error, out) =>
      error === null || fine.includes(Number(error.code)) ? ok(out) : fail(error),
    );
  });

export async function programs(): Promise<ReadonlyMap<number, Program>> {
  const out = await said("ps", ["-axo", "pid=,ppid=,pgid="]);
  return new Map(
    out.split("\n").flatMap((line) => {
      const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
      return pid && group !== undefined ? [[pid, { pid, parent: parent!, group }] as const] : [];
    }),
  );
}

const portOf = (address: string) => Number(address.slice(address.lastIndexOf(":") + 1));

/** Every program that waits for connections here. */
export async function listeners(platform: string): Promise<ReadonlyArray<Listener>> {
  const found = new Map<string, Listener>();
  const add = (one: Listener) => {
    if (one.port > 0) found.set(`${one.pid}:${one.port}`, one);
  };
  if (platform === "linux") {
    for (const line of (await said("ss", ["-Hltnp"])).split("\n")) {
      const port = portOf(line.trim().split(/\s+/)[3] ?? "");
      for (const [, name, pid] of line.matchAll(/\("([^"]+)",pid=(\d+)/g))
        add({ pid: Number(pid), name: name!, port });
    }
    return [...found.values()];
  }
  let [pid, name] = [0, ""];
  // It ends with 1 when nothing listens.
  const out = await said("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], [0, 1]);
  for (const line of out.split("\n")) {
    const rest = line.slice(1);
    if (line.startsWith("p")) pid = Number(rest);
    else if (line.startsWith("c")) name = rest;
    else if (line.startsWith("n")) add({ pid, name, port: portOf(rest) });
  }
  return [...found.values()];
}
