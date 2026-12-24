/**
 * Makes all files of a release in a folder: `node release.ts <folder> [--node <folder>] [--here]`.
 * `--node`: where the archives of nodejs.org are, or are put. `--here`: only for this computer, with
 * the Node that runs this. Everything a script downloads later is written into it with its checksum.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import packageJson from "../package.json" with { type: "json" };
import parts from "../setup/parts.json" with { type: "json" };
import { programIn } from "../src/program.ts";
import node from "./node.json" with { type: "json" };

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: { node: { type: "string" }, here: { type: "boolean", default: false } },
});
const [given] = positionals;
if (given === undefined) throw new Error("Say where to: node release.ts <folder>");
const out = NodePath.resolve(given);
const own = NodePath.join(import.meta.dirname, "..");
const { version } = packageJson;
const REPOSITORY = "WWW-SuperStudios/interfusion-portal";
const FROM = `https://github.com/${REPOSITORY}/releases/download/v${version}`;
const TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"] as const;
type Target = (typeof TARGETS)[number];

const read = (file: string) => NodeFS.readFileSync(NodePath.join(own, file), "utf8");
const sumOf = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
const run = (program: string, ...args: ReadonlyArray<string>) => {
  // Tar and one build of our own, in the shell or the job that makes the release.
  const said = NodeChildProcess.spawnSync(program, args, { stdio: "inherit" });
  if (said.status !== 0) throw new Error(`${program} ${args.join(" ")} ended with ${said.status}.`);
};

/** What a Mac keeps beside its files is nothing for a Linux to unpack. */
const pack = (to: string, from: string, name: string) =>
  run(
    "tar",
    ...(process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : []),
    "-czf",
    to,
    "-C",
    from,
    name,
  );

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "portal-release-"));
NodeFS.rmSync(out, { recursive: true, force: true });
NodeFS.mkdirSync(out, { recursive: true });
const program = NodePath.join(work, "program");
run(process.execPath, NodePath.join(own, "scripts/build.ts"), program);
const { id } = programIn(program);

/** The program of Node for one system, from its maker's own archive. */
async function nodeFor(target: Target, to: string): Promise<void> {
  if (values.here) {
    NodeFS.copyFileSync(process.execPath, NodePath.join(to, "node"));
    return;
  }
  const folder = NodePath.resolve(values.node ?? NodePath.join(work, "node"));
  NodeFS.mkdirSync(folder, { recursive: true });
  const name = `node-v${node.version}-${target}`;
  const file = NodePath.join(folder, `${name}.tar.gz`);
  if (!NodeFS.existsSync(file)) {
    const answer = await fetch(`${node.from}/v${node.version}/${name}.tar.gz`);
    if (!answer.ok) throw new Error(`${answer.url} answered ${answer.status}.`);
    NodeFS.writeFileSync(file, Buffer.from(await answer.arrayBuffer()));
  }
  if (sumOf(file) !== node.sha256[target])
    throw new Error(`${file} is not what nodejs.org published.`);
  run("tar", "-xzf", file, "-C", to, "--strip-components", "2", `${name}/bin/node`);
  run(
    "tar",
    "-xzf",
    file,
    "-C",
    NodePath.dirname(to),
    "--strip-components",
    "1",
    `${name}/LICENSE`,
  );
}

const sums: Record<string, string> = {};
/** Only what calls home from a Windows computer while its space is being made: Node and the program. */
async function callsForWindows(): Promise<void> {
  const target = "win32-x64";
  const root = NodePath.join(work, target, "interfusion-portal");
  NodeFS.mkdirSync(root, { recursive: true });
  const folder = NodePath.resolve(values.node ?? NodePath.join(work, "node"));
  const file = NodePath.join(folder, `node-v${node.version}-win-x64.exe`);
  if (!NodeFS.existsSync(file)) {
    const answer = await fetch(`${node.from}/v${node.version}/win-x64/node.exe`);
    if (!answer.ok) throw new Error(`${answer.url} answered ${answer.status}.`);
    NodeFS.writeFileSync(file, Buffer.from(await answer.arrayBuffer()));
  }
  if (sumOf(file) !== node.sha256[target])
    throw new Error(`${file} is not what nodejs.org published.`);
  NodeFS.copyFileSync(file, NodePath.join(root, "node.exe"));
  NodeFS.cpSync(program, NodePath.join(root, "program"), { recursive: true });
  // The licence of Node is the same for every system.
  NodeFS.copyFileSync(
    NodePath.join(work, "linux-x64/interfusion-portal/node/LICENSE"),
    NodePath.join(root, "LICENSE-node"),
  );
  for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.md"])
    NodeFS.writeFileSync(NodePath.join(root, name), read(`public/${name}`));
  const name = `interfusion-portal-${version}-${target}.tar.gz`;
  pack(NodePath.join(out, name), NodePath.dirname(root), "interfusion-portal");
  sums[target] = sumOf(NodePath.join(out, name));
}

const targets = values.here
  ? TARGETS.filter((one) => one === `${process.platform}-${process.arch}`)
  : TARGETS;
if (targets.length === 0) throw new Error("Portal is not made for this system.");
for (const target of targets) {
  const root = NodePath.join(work, target, "interfusion-portal");
  const bin = NodePath.join(root, "node/bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "bin"));
  await nodeFor(target, bin);
  NodeFS.chmodSync(NodePath.join(bin, "node"), 0o755);
  NodeFS.cpSync(program, NodePath.join(root, "programs", id), { recursive: true });
  NodeFS.symlinkSync(NodePath.join("programs", id), NodePath.join(root, "current"));
  for (const [name, file] of [
    ["start.sh", "setup/start.sh"],
    ["bin/interfusion-portal", "setup/command.sh"],
    ["bin/interfusion", "setup/agents-command.sh"],
    ["LICENSE", "public/LICENSE"],
    ["THIRD-PARTY-NOTICES.md", "public/THIRD-PARTY-NOTICES.md"],
  ] as const) {
    NodeFS.writeFileSync(NodePath.join(root, name), read(file));
    if (file.endsWith(".sh")) NodeFS.chmodSync(NodePath.join(root, name), 0o755);
  }
  const name = `interfusion-portal-${version}-${target}.tar.gz`;
  pack(NodePath.join(out, name), NodePath.dirname(root), "interfusion-portal");
  sums[target] = sumOf(NodePath.join(out, name));
}

if (!values.here) await callsForWindows();

const { multipass, ubuntu } = parts;
const multipassUrl = (file: string) =>
  `${multipass.from}/v${multipass.version}/multipass-${multipass.version}%2B${file}`;
const filled = (file: string) =>
  read(file)
    .replaceAll("@VERSION@", version)
    .replaceAll("@FROM@", FROM)
    .replace("@CLOUD_INIT@\n", read("setup/cloud-init.yaml"))
    .replaceAll("@UBUNTU@", ubuntu.version)
    .replaceAll("@UBUNTU_MB@", String(ubuntu.mb))
    .replaceAll("@MULTIPASS_VERSION@", multipass.version)
    .replaceAll(/@MULTIPASS_(mac|windows)_(URL|SUM|MB)@/g, (_, system, what) => {
      const { file, sha256, mb } = multipass[system as "mac" | "windows"];
      return what === "URL" ? multipassUrl(file) : what === "SUM" ? sha256 : String(mb);
    })
    // What this release was not made for stays marked, and the script says so.
    .replaceAll(
      /@SUM_(\w+?)_(\w+?)@/g,
      (all, system, processor) => sums[`${system}-${processor}`] ?? all,
    );
for (const name of ["portal.sh", "portal.ps1"])
  NodeFS.writeFileSync(NodePath.join(out, name), filled(`setup/${name}`), { mode: 0o755 });

// The other ways in. Each brings one of the two scripts and nothing of its own.
const npm = NodePath.join(work, "npm");
NodeFS.mkdirSync(npm);
for (const name of ["portal.sh", "portal.ps1"])
  NodeFS.copyFileSync(NodePath.join(out, name), NodePath.join(npm, name));
NodeFS.copyFileSync(
  NodePath.join(own, "npm/interfusion.mjs"),
  NodePath.join(npm, "interfusion.mjs"),
);
NodeFS.writeFileSync(NodePath.join(npm, "README.md"), read("npm/README.md"));
NodeFS.writeFileSync(NodePath.join(npm, "LICENSE"), read("public/LICENSE"));
NodeFS.writeFileSync(
  NodePath.join(npm, "package.json"),
  `${JSON.stringify(
    {
      name: "interfusion",
      version,
      description: "Let Claude Code and Codex work on your other computers. npx interfusion portal",
      license: "MIT",
      type: "module",
      bin: { interfusion: "interfusion.mjs" },
      files: ["interfusion.mjs", "portal.sh", "portal.ps1"],
      engines: { node: ">=20" },
      repository: { type: "git", url: `git+https://github.com/${REPOSITORY}.git` },
      homepage: `https://github.com/${REPOSITORY}`,
    },
    null,
    2,
  )}\n`,
);
NodeFS.mkdirSync(NodePath.join(work, "pack"));
NodeFS.renameSync(npm, NodePath.join(work, "pack/package"));
pack(NodePath.join(out, `interfusion-${version}.tgz`), NodePath.join(work, "pack"), "package");

const [sh, ps1] = ["portal.sh", "portal.ps1"].map((name) => sumOf(NodePath.join(out, name)));
NodeFS.writeFileSync(
  NodePath.join(out, "interfusion-portal.rb"),
  `class InterfusionPortal < Formula
  desc "Let Claude Code and Codex work on your other computers"
  homepage "https://github.com/${REPOSITORY}"
  url "${FROM}/portal.sh"
  version "${version}"
  sha256 "${sh}"
  license "MIT"

  def install
    bin.install "portal.sh" => "interfusion-portal"
  end

  def caveats
    <<~EOS
      Uninstalling this formula takes only the script away. To take away what it made on
      this computer, run this first: interfusion-portal remove
    EOS
  end

  test do
    assert_match "sealed space", shell_output("#{bin}/interfusion-portal help")
  end
end
`,
);
NodeFS.writeFileSync(
  NodePath.join(out, "interfusion-portal.json"),
  `${JSON.stringify(
    {
      version,
      description: "Let Claude Code and Codex work on your other computers",
      homepage: `https://github.com/${REPOSITORY}`,
      license: "MIT",
      url: `${FROM}/portal.ps1`,
      hash: ps1,
      bin: [["portal.ps1", "interfusion-portal"]],
      notes: "Before you uninstall this, run: interfusion-portal remove",
      checkver: { github: `https://github.com/${REPOSITORY}` },
      autoupdate: {
        url: `https://github.com/${REPOSITORY}/releases/download/v$version/portal.ps1`,
      },
    },
    null,
    4,
  )}\n`,
);
const all = NodeFS.readdirSync(out).toSorted();
NodeFS.writeFileSync(
  NodePath.join(out, "SHA256SUMS"),
  all.map((name) => `${sumOf(NodePath.join(out, name))}  ${name}\n`).join(""),
);
NodeFS.rmSync(work, { recursive: true, force: true });
for (const name of all)
  console.log(`${Math.round(NodeFS.statSync(NodePath.join(out, name)).size / 1_024)} KB  ${name}`);
