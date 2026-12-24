/** Keeps this computer awake while an agent works here, by the way its own system has for it. */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by the calling thread until the script ends.
const WINDOWS = `$t = Add-Type -Name Power -Namespace Interfusion -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void]$t::SetThreadExecutionState([uint32]2147483649); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadToEnd()`;
const windows = (program: string) => [
  program,
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  WINDOWS,
];

/** Says one line once it holds, and lets go when what it reads from ends, as when the core dies. */
function holder(platform: string): ReadonlyArray<string> | null {
  const hold = "echo held && exec cat";
  // Inside Windows it is Windows that sleeps.
  if (platform === "linux" && NodeOS.release().toLowerCase().includes("microsoft"))
    return windows("powershell.exe");
  if (platform === "darwin") return ["caffeinate", "-i", "sh", "-c", hold];
  if (platform === "linux")
    return [
      "systemd-inhibit",
      "--what=sleep",
      "--who=Interfusion",
      "--why=Agents are working",
      "--mode=block",
      "sh",
      "-c",
      hold,
    ];
  if (platform === "win32")
    return windows(
      NodePath.join(
        process.env["SystemRoot"] ?? "C:\\Windows", // Where Windows says it is
        "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ),
    );
  return null;
}

export class Awake {
  readonly #holder: ReadonlyArray<string> | null;
  readonly #wanted: () => boolean;
  readonly #fault: (words: string, cause: unknown) => void;
  #held: { readonly holds: Promise<string | null>; readonly end: () => void } | null = null;
  /** Said once, not again for every answer. */
  #told = "";

  constructor(input: {
    readonly platform: string;
    /** Whether an agent works here and the person wants the computer awake for it. */
    readonly wanted: () => boolean;
    readonly fault: (words: string, cause: unknown) => void;
  }) {
    this.#holder = holder(input.platform);
    this.#wanted = input.wanted;
    this.#fault = input.fault;
  }

  /** Holds or lets go, as it is wanted now. */
  look(): void {
    if (this.#held !== null && !this.#wanted()) this.close();
    if (this.#held !== null || !this.#wanted()) return;
    const held = this.#hold();
    this.#held = held;
    void held.holds.then((no) => {
      if (this.#held === held && no !== null) this.#held = null;
      if (no === null || no === this.#told) return;
      this.#told = no;
      this.#fault("This computer may go to sleep while agents work", new Error(no));
    });
  }

  /** Whether it can be held awake at all: null when it can, or why not. */
  async can(): Promise<string | null> {
    const one = this.#held ?? this.#hold();
    const no = await one.holds;
    if (one !== this.#held) one.end();
    return no;
  }

  close(): void {
    this.#held?.end();
    this.#held = null;
  }

  #hold() {
    const { promise: holds, resolve } = Promise.withResolvers<string | null>();
    if (this.#holder === null) {
      resolve("Interfusion does not know how to keep this system awake.");
      return { holds, end: () => {} };
    }
    const [program, ...args] = this.#holder;
    // It takes no room and lives as long as the work it watches over.
    const child = NodeChildProcess.spawn(program!, args, { stdio: ["pipe", "pipe", "pipe"] });
    let words = "";
    child.stderr.on("data", (part: Buffer) => (words += part.toString()));
    child.stdout.once("data", () => resolve(null));
    child.on("error", (error) => resolve(error.message));
    child.on("close", (code) => {
      resolve(words.trim() || `${program} ended (${code}).`);
      if (this.#held?.holds !== holds) return;
      // It let go by itself. The next thing that happens here takes hold again.
      this.#held = null;
    });
    return { holds, end: () => void child.stdin.end() };
  }
}
