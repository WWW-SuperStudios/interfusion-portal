import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { DoorFault } from "./config.ts";
import type { JobRecord } from "./door.ts";
import { runnerBeside } from "./runnerFile.ts";

/** Interfusion ended or started again while it was asked. */
class DoorClosed extends DoorFault {
  constructor() {
    super("os", "Interfusion closed before it answered. Try again once it runs.");
  }
}

type Question =
  | { readonly t: "control"; readonly job: string; readonly action: "stop" }
  | { readonly t: "record"; readonly job: string; readonly ended?: boolean };

function ask(
  socket: string,
  question: Question,
  gone?: AbortSignal,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const connection = NodeNet.createConnection({
      path: socket,
      ...(gone === undefined ? {} : { signal: gone }),
    });
    let text = "";
    connection.setEncoding("utf8");
    connection.once("error", (error: NodeJS.ErrnoException) =>
      reject(
        // The computer or the app went down and left its address behind.
        error.code === "ECONNREFUSED" || error.code === "ENOENT"
          ? new DoorFault(
              "os",
              "Interfusion is not running on this computer. Open it, then try again.",
            )
          : error.code === "ECONNRESET" || error.code === "EPIPE"
            ? new DoorClosed()
            : error,
      ),
    );
    connection.on("data", (part) => (text += part));
    connection.once("end", () => {
      if (!text.endsWith("\n")) return reject(new DoorClosed());
      try {
        const reply = JSON.parse(text) as Record<string, unknown>;
        if (reply.t === "refused") throw new DoorFault("usage", String(reply.message));
        resolve(reply);
      } catch (error) {
        reject(error as Error);
      }
    });
    connection.write(`${JSON.stringify(question)}\n`);
  });
}

export const stopJob = async (socket: string, job: string) =>
  void (await ask(socket, { t: "control", job, action: "stop" }));

/** What the door knows of a job; with `ended`, once it has ended. `gone` ends the question. */
export const jobRecord = async (socket: string, job: string, ended = false, gone?: AbortSignal) =>
  (await ask(socket, { t: "record", job, ended }, gone)).record as JobRecord | null;

/** Starts a job declared long on its own. Returns once the door has it on record, or refused it. */
export async function startLong(options: {
  readonly socket: string;
  /** The door's folder: the log goes there. */
  readonly home: string;
  readonly reason: string;
  readonly seconds: number;
  readonly command: string;
  readonly cwd: string;
  /** What the command finds in its environment. Left out: what this process has. */
  readonly env?: Readonly<Record<string, string>>;
  /** Hears the id before the job begins. */
  readonly named?: (job: string) => void;
}): Promise<{ readonly job: string; readonly log: string }> {
  const { socket, reason, seconds, command, cwd } = options;
  // One process may start several in the same moment.
  const job = `long-${Date.now().toString(36)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  options.named?.(job);
  const folder = NodePath.join(options.home, "logs");
  NodeFS.mkdirSync(folder, { recursive: true });
  const log = NodePath.join(folder, `${job}.log`);
  const out = NodeFS.openSync(log, "ax");
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      runnerBeside(import.meta.url),
      "run",
      "--socket",
      socket,
      "--job",
      job,
      "--wait",
      "room",
      "--long-s",
      String(seconds),
      "--long-why",
      reason,
      "--long-log",
      log,
      "--",
      "/bin/sh",
      "-c",
      command,
    ],
    {
      cwd,
      detached: true,
      stdio: ["ignore", out, out],
      // The runner is a plain Node program also when this process is Electron.
      // Hands the shell's whole environment on to its command; reads no setting.
      env: { ...(options.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  NodeFS.closeSync(out);
  let ended: string | null = null;
  child.once("error", (error) => (ended = error.message));
  child.once("exit", (code) => (ended ??= `it ended with ${code}`));
  while ((await jobRecord(socket, job)) === null) {
    if (ended !== null)
      throw new DoorFault("usage", NodeFS.readFileSync(log, "utf8").trim() || ended);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.unref();
  return { job, log };
}
