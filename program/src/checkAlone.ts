/** `check`: starts every part that a build or a computer could lack, in a folder that is deleted again. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MachineDoor } from "../lib/machine/index.ts";

import { empty } from "./copies.ts";
import { git } from "./git.ts";
import { PortalFile } from "./portalFile.ts";

export async function check(): Promise<void> {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "interfusion-portal-")),
  );
  const parts: ReadonlyArray<readonly [part: string, works: () => Promise<unknown>]> = [
    [
      "door",
      async () => {
        const door = new MachineDoor({ home, claudeConfigDir: NodePath.join(home, "claude") });
        await door.start();
        if (!NodeFS.existsSync(door.runnerPath)) throw new Error("Its runner is missing.");
        door.close();
      },
    ],
    [
      "file",
      async () => {
        const file = PortalFile.open(NodePath.join(home, "portal"), "check", 0);
        if (file === null) throw new Error("The folder cannot be held.");
        file.close();
      },
    ],
    ["git", () => git(home, ["--version"])],
    ["deleting", () => empty([home])],
  ];
  for (const [part, works] of parts)
    try {
      await works();
    } catch (cause) {
      NodeFS.rmSync(home, { recursive: true, force: true });
      throw new Error(`check: ${part} does not work here`, { cause });
    }
  console.log("check: everything a start needs works");
}
