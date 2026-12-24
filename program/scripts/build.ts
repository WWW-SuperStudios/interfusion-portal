/**
 * Builds the program into a folder: `node build.ts <folder> [--contents <file>]`. It is one readable
 * file and a few beside it. The same source gives the same bytes.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { rolldown } from "rolldown";

import packageJson from "../package.json" with { type: "json" };
import { ABOUT_FILE, programIn } from "../src/program.ts";
import node from "./node.json" with { type: "json" };

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: { contents: { type: "string" } },
});
const [given] = positionals;
if (given === undefined) throw new Error("Say where to: node build.ts <folder>");
const out = NodePath.resolve(given);
const own = NodePath.join(import.meta.dirname, "..");
/** The door starts this one from beside its own code. */
const runner = new URL("runner.mjs", import.meta.resolve("../lib/machine/index.ts"));

NodeFS.rmSync(out, { recursive: true, force: true });
const build = await rolldown({
  cwd: own,
  // Each is started by its path, so each stays a file of its own.
  input: { main: "src/main.ts", cli: "src/cli.ts", emptying: "src/emptying.ts" },
  platform: "node",
  // The usual file of this package cannot be read by a bundler.
  resolve: { alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" } },
});
const { output } = await build.write({
  dir: out,
  format: "esm",
  entryFileNames: "[name].mjs",
  chunkFileNames: "[name]-[hash].mjs",
});
await build.close();
NodeFS.copyFileSync(NodeURL.fileURLToPath(runner), NodePath.join(out, "runner.mjs"));
NodeFS.writeFileSync(
  NodePath.join(out, ABOUT_FILE),
  `${JSON.stringify({ version: packageJson.version, node: node.version })}\n`,
);
if (values.contents !== undefined) {
  const modules = output.flatMap((one) =>
    one.type === "chunk"
      ? Object.entries(one.modules).map(([id, { renderedLength }]) => [id, renderedLength] as const)
      : [],
  );
  NodeFS.writeFileSync(values.contents, JSON.stringify(modules));
}
const { id, files } = programIn(out);
const bytes = Object.values(files).reduce((sum, one) => sum + one.length, 0);
console.log(
  `Portal ${packageJson.version} (${id}): ${Object.keys(files).length} files, ${Math.round(bytes / 1_024)} KB`,
);
