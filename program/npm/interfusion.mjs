#!/usr/bin/env node
// `npx interfusion portal`: starts the script of the release for this system. The script is in this
// package, byte for byte as the release has it, and does all the work.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const [what, ...words] = process.argv.slice(2);
if (what !== "portal") {
  console.error(
    "This package has one command: interfusion portal\nThe Interfusion app brings its own command.",
  );
  process.exit(what === undefined || what === "--help" ? 0 : 1);
}
const at = (name) => NodeURL.fileURLToPath(new URL(name, import.meta.url));
const [program, ...args] =
  process.platform === "win32"
    ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", at("portal.ps1")]
    : ["/bin/sh", at("portal.sh")];
// It only starts the script beside it, in the terminal of whoever typed this.
const { status, error } = NodeChildProcess.spawnSync(program, [...args, ...words], {
  stdio: "inherit",
});
if (error !== undefined) console.error(`It could not be started: ${error.message}`);
process.exit(status ?? 1);
