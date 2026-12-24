/**
 * `service on` and `service off`: a core with no desktop app, on a computer that is always on. The
 * system starts it with the computer and again when it breaks. Linux with systemd only: on a Mac and
 * on Windows the desktop app starts its core.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isDataFolder } from "../lib/shared/dataFolder.ts";
import { isServerOwnershipLockHeld, readServerOwner } from "../lib/shared/serverOwnershipLock.ts";

import { Refused } from "./refused.ts";

/** Which program it starts. Both can be on: Portal alone waits while Interfusion looks after its folder. */
export interface Served {
  readonly unit: string;
  readonly name: string;
}
const CORE: Served = { unit: "interfusion.service", name: "Interfusion" };
export const PORTAL: Served = { unit: "interfusion-portal.service", name: "Interfusion Portal" };
// Where systemd looks for what a person adds, unless they moved their settings.
const CONFIG = process.env["XDG_CONFIG_HOME"] ?? NodePath.join(NodeOS.homedir(), ".config");
const fileOf = ({ unit }: Served) => NodePath.join(CONFIG, "systemd", "user", unit);
const HOME = "X-Interfusion-Home=";

/** Runs one of the system's own commands and gives what it says, or refuses with its words. */
const run = (program: string, ...args: ReadonlyArray<string>): string => {
  // A short question to the system, before any core runs that could be asked.
  const said = NodeChildProcess.spawnSync(program, args, { encoding: "utf8" });
  if (said.error !== undefined || said.status !== 0)
    throw new Refused(
      `\`${[program, ...args].join(" ")}\` failed: ${said.error?.message ?? said.stderr.trim()}`,
    );
  return said.stdout.trim();
};
const manager = (...args: ReadonlyArray<string>) => run("systemctl", "--user", ...args);

/** systemd reads `%` in every value, quotes and backslashes in words, and `$` in a command. */
const value = (text: string) => text.replaceAll("%", "%%");
const word = (text: string) => `"${value(text).replace(/["\\]/g, "\\$&")}"`;

const unitOf = (
  { name }: Served,
  home: string,
  command: ReadonlyArray<string>,
  path: string,
) => `[Unit]
Description=${name}
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
${HOME}${home}
# The core says itself when it is ready (systemd-notify). Bringing old chats over may take long.
Type=notify
NotifyAccess=all
TimeoutStartSec=infinity
WorkingDirectory=%h
Environment=${word(`PATH=${path}`)}
# What the agents need here and a login shell would give them. The person writes this file.
EnvironmentFile=-${value(NodePath.join(home, "service.env"))}
ExecStart=${command.map((one) => word(one).replaceAll("$", "$$$$")).join(" ")}
# The core ends its agents in its own order. What is left after that goes with it.
KillMode=mixed
# How it ends when it was told to.
SuccessExitStatus=130
Restart=always
RestartSec=5
# One agent that takes too much memory must not end the core, and goes before it does.
OOMPolicy=continue
OOMScoreAdjust=100
MemoryLow=1536M
CPUWeight=1000
IOWeight=1000

[Install]
WantedBy=default.target
`;

/** The folder the installed service is for; undefined when it names none, null without a service. */
export const serviceHome = (one = CORE) =>
  NodeFS.existsSync(fileOf(one))
    ? NodeFS.readFileSync(fileOf(one), "utf8")
        .split("\n")
        .find((line) => line.startsWith(HOME))
        ?.slice(HOME.length)
    : null;

const linuxOnly = () => {
  if (NodeOS.platform() !== "linux")
    throw new Refused("Only Linux runs Interfusion as a service. Here the desktop app starts it.");
};

/**
 * `args`: what `serve` gets. `signIn`: whose sign-in to Claude and Codex its agents use, which has to
 * be said for any folder but Interfusion's own. It comes back once the core answers.
 */
export function serviceOn(
  home: string,
  main: string,
  args: ReadonlyArray<string>,
  signIn = isDataFolder(home) ? "person" : undefined,
): string {
  linuxOnly();
  if (signIn !== "own" && signIn !== "person")
    throw new Refused(
      `Say whose sign-in to Claude and Codex the agents use with ${home}: --sign-in person for the one you have on this computer, or --sign-in own for an empty one inside that folder.`,
    );
  if (/[\r\n]/.test(home)) throw new Refused("The folder's name has a line break in it.");
  const has = serviceHome();
  if (has !== null)
    throw new Refused(
      `The service is on already, for ${has ?? "a folder it does not name"} (${fileOf(CORE)}). Switch that one off first.`,
    );
  const state = NodePath.join(home, "userdata");
  if (isServerOwnershipLockHeld(state)) {
    const by = readServerOwner(state);
    throw new Refused(
      `${by === null ? "Another Interfusion" : `${by.name} (pid ${by.pid})`} uses ${home} now. Stop it first.`,
    );
  }
  const command = [process.execPath, main, "serve", "--home", home, "--sign-in", signIn, ...args];
  switchOn(CORE, home, command);
  return `Interfusion runs and starts with this computer. Its log: journalctl --user --unit ${CORE.unit}`;
}

/** Has the system start this with the computer, and comes back once it is ready. */
export function switchOn(one: Served, home: string, command: ReadonlyArray<string>): void {
  const user = NodeOS.userInfo().username;
  const file = fileOf(one);
  if (run("loginctl", "show-user", user, "--property=Linger", "--value") !== "yes")
    throw new Refused(
      `This computer ends your programs when you log out, so it would not start by itself. Run \`loginctl enable-linger ${user}\`, then this again.`,
    );
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  // The service finds the same programs as the shell that switched it on.
  NodeFS.writeFileSync(file, unitOf(one, home, command, process.env["PATH"] ?? ""), { flag: "wx" });
  manager("daemon-reload");
  try {
    manager("enable", "--now", one.unit);
  } catch (error) {
    const log = run("journalctl", "--user", "--unit", one.unit, "--lines", "20", "--output", "cat");
    switchOff(one, home);
    throw new Refused(`It did not start, so the service is off again. Its last words:\n${log}`, {
      cause: error,
    });
  }
}

export function serviceOff(home: string): string {
  linuxOnly();
  switchOff(CORE, home);
  return "The service is off. Its folder is as it was.";
}

export function switchOff(one: Served, home: string): void {
  const has = serviceHome(one);
  if (has === null) throw new Refused("The service is not on.");
  if (has !== home)
    throw new Refused(`The service runs for ${has ?? "a folder it does not name"}, not ${home}.`);
  manager("disable", "--now", one.unit);
  NodeFS.rmSync(fileOf(one));
  manager("daemon-reload");
}

// Portal alone, on every system that can be a home or a helper by itself.

const PLIST = "com.interfusion.portal";
const plistFile = () =>
  NodePath.join(NodeOS.homedir(), "Library", "LaunchAgents", `${PLIST}.plist`);
const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const macLog = (folder: string) => NodePath.join(folder, "portal.log");
const plist = (folder: string, path: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${PLIST}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(NodePath.join(folder, "start.sh"))}</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(macLog(folder))}</string>
  <key>StandardErrorPath</key><string>${xml(macLog(folder))}</string>
</dict></plist>
`;
const mac = () => `gui/${NodeOS.userInfo().uid}`;

/** Starts Portal with this computer, and comes back once it says where it is. */
export function portalOn(folder: string): void {
  const start = NodePath.join(folder, "start.sh");
  if (!NodeFS.existsSync(start))
    throw new Refused(
      `Portal is not installed in ${folder}. In a terminal of its own: interfusion-portal serve`,
    );
  if (NodeOS.platform() === "linux") {
    if (serviceHome(PORTAL) === null) switchOn(PORTAL, folder, ["/bin/sh", start]);
    else manager("start", PORTAL.unit);
    return;
  }
  if (NodeOS.platform() !== "darwin")
    throw new Refused("On this system Portal runs only in a terminal: interfusion-portal serve");
  const file = plistFile();
  const card = NodePath.join(folder, "holder.json");
  if (NodeFS.existsSync(file)) run("launchctl", "kickstart", `${mac()}/${PLIST}`);
  else {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    // Agents started by macOS find their programs where the person's own shell finds them.
    const path = process.env["PATH"] ?? "";
    NodeFS.writeFileSync(file, plist(folder, path), { flag: "wx" });
    run("launchctl", "bootstrap", mac(), file);
  }
  // launchctl comes back at once. Portal says where it is as soon as it answers.
  // Its log says why it did not begin.
  for (let n = 0; n < 150 && !NodeFS.existsSync(card); n += 1)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  if (!NodeFS.existsSync(card))
    throw new Refused(`Portal did not begin. Its last words:\n${logOf(folder)}`);
}

export function portalOff(folder: string): void {
  if (NodeOS.platform() === "linux") return switchOff(PORTAL, folder);
  const file = plistFile();
  if (!NodeFS.existsSync(file)) throw new Refused("It does not start with this computer.");
  run("launchctl", "bootout", `${mac()}/${PLIST}`);
  NodeFS.rmSync(file);
}

/** The last lines Portal wrote on this computer. */
export function logOf(folder: string): string {
  if (NodeOS.platform() === "linux")
    return run("journalctl", "--user", "--unit", PORTAL.unit, "--lines", "80", "--output", "cat");
  const file = macLog(folder);
  return NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").split("\n").slice(-80).join("\n")
    : "There is no log yet.";
}

/** Tells the system that started this, if it waits for that. */
export function saysReady(): void {
  // Systemd names its own socket here.
  if (process.env["NOTIFY_SOCKET"] !== undefined) run("systemd-notify", "--ready");
}
