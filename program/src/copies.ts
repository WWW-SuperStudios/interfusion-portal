/** A chat's own copy of a project: a Git worktree on a branch of its own, ready to work in. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import { signalAll } from "./agents/agent.ts";
import { beside } from "./beside.ts";
import { git, GitFailed, isRepository } from "./git.ts";
import type { Copy } from "./model.ts";

/** `Fix the login page!` becomes `fix-the-login-page`: the first words that fit. */
function slug(text: string): string {
  let short = "";
  for (const word of text
    .normalize("NFKD")
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? []) {
    if (short.length + word.length > 40) break;
    short = short === "" ? word : `${short}-${word}`;
  }
  return short || "chat";
}

export async function makeCopy(input: {
  readonly project: string;
  readonly copy: Copy;
  /** What the chat is about: names the branch when the person did not. */
  readonly about: string;
  /** The folder all copies are in. */
  readonly root: string;
  /** Where it was before it was cleaned up: it comes back there, on its own branch. */
  readonly again: string | null;
  /** Its branch is there already and is only opened. */
  readonly open?: boolean;
}): Promise<{ readonly folder: string; readonly branch: string }> {
  const { project, copy, again } = input;
  if (again !== null) {
    if (copy.branch === null) throw new GitFailed(`${again} is gone, and nobody knows its branch.`);
    if (!NodeFS.existsSync(again)) {
      await forget(await repositoryOf(project), again);
      await NodeFSP.mkdir(NodePath.dirname(again), { recursive: true });
      await git(project, ["worktree", "add", "--quiet", "--", again, copy.branch]);
    }
    return { folder: again, branch: copy.branch };
  }
  if (!(await isRepository(project)))
    throw new GitFailed(`${project} is not in Git, so a chat cannot get its own copy of it.`);
  const mark = NodeCrypto.randomBytes(3).toString("hex");
  const branch = copy.branch ?? `interfusion/${slug(input.about)}-${mark}`;
  let from = copy.from;
  if (copy.fresh) {
    const remote = (await git(project, ["remote"])).split("\n")[0]!;
    if (remote === "") throw new GitFailed("This repository has no remote to start from.");
    const name = from.replace(new RegExp(`^${remote}/`), "");
    await git(project, ["fetch", "--quiet", remote, name]);
    from = `${remote}/${name}`;
  }
  const folder = NodePath.join(
    input.root,
    NodePath.basename(project),
    `${slug(copy.branch ?? input.about)}-${mark}`,
  );
  await NodeFSP.mkdir(NodePath.dirname(folder), { recursive: true });
  await git(project, [
    "worktree",
    "add",
    "--quiet",
    ...(input.open === true
      ? ["--", folder, branch]
      : ["--no-track", "-b", branch, "--", folder, from]),
  ]);
  return { folder: await NodeFSP.realpath(folder), branch };
}

/** What is in a copy, as far as it matters for taking it away. */
export interface CopyState {
  readonly head: string;
  /** Null when it is on none, so its commits would be lost with it. */
  readonly branch: string | null;
  /** Nothing was committed in it since it was made. */
  readonly unchanged: boolean;
  /** Somebody told git to keep it. */
  readonly locked: boolean;
  readonly edited: ReadonlyArray<string>;
  readonly added: ReadonlyArray<string>;
  /** What git leaves alone, such as installed packages and a `.env`. */
  readonly ignored: ReadonlyArray<string>;
}

/** Null when it is not there any more. */
export async function lookAtCopy(folder: string): Promise<CopyState | null> {
  if (!NodeFS.existsSync(folder)) return null;
  const mark = NodeFS.lstatSync(NodePath.join(folder, ".git"), { throwIfNoEntry: false });
  if (mark?.isFile() !== true) throw new GitFailed("It is no copy that Git made.");
  const [said, own] = await Promise.all([
    git(folder, [
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
      "--ignored=matching",
      "--no-renames",
      "-z",
    ]),
    git(folder, ["rev-parse", "--absolute-git-dir"]),
  ]);
  const lines = said.split("\0");
  const after = (start: string) =>
    lines.flatMap((line) => (line.startsWith(start) ? [line.slice(start.length)] : []));
  const [head] = after("# branch.oid ");
  const [on] = after("# branch.head ");
  if (head === undefined || head === "(initial)") throw new GitFailed("It has no commit yet.");
  const branch = on === undefined || on === "(detached)" ? null : on;
  const moves =
    branch === null
      ? ""
      : await git(folder, ["reflog", "show", "--format=%H", `refs/heads/${branch}`, "--"]);
  return {
    head,
    branch,
    unchanged: moves.trim().split("\n").at(-1) === head,
    locked: NodeFS.existsSync(NodePath.join(own.trim(), "locked")),
    edited: lines.flatMap((line) =>
      /^[1u] /.test(line)
        ? [
            line
              .split(" ")
              .slice(line.startsWith("1") ? 8 : 10)
              .join(" "),
          ]
        : [],
    ),
    added: after("? "),
    ignored: after("! "),
  };
}

/** Where the branches and commits of a folder are, whichever copy it is. */
const repositoryOf = async (folder: string) =>
  (await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();

/** Git keeps a list of copies; one that is gone would hold its branch for ever. */
const forget = (repository: string, folder: string) =>
  git(NodePath.dirname(folder), ["worktree", "remove", "--force", "--", folder], {
    env: { GIT_DIR: repository },
    // 128: it was not on the list.
    fine: [0, 128],
  });

/** What a copy is called while its files are being deleted. */
const GOING = ".going-";

/**
 * Takes a copy away, if it still is as it was seen. Its name is free at once, so a chat that needs
 * it meanwhile can have it again. Its branch stays. Gives the space the disk got back, or null
 * when it changed and was left alone.
 */
export async function dropCopy(
  folder: string,
  seen: CopyState,
  /** Runs right before, in the same moment. False leaves the copy alone. */
  last: () => boolean,
): Promise<number | null> {
  const repository = await repositoryOf(folder);
  if (!NodeUtil.isDeepStrictEqual(await lookAtCopy(folder), seen) || !last()) return null;
  const going = NodePath.join(
    NodePath.dirname(folder),
    `${GOING}${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  NodeFS.renameSync(folder, going);
  await forget(repository, folder);
  return empty([going]);
}

const freeAt = async (folder: string) => {
  const { bavail, bsize } = await NodeFSP.statfs(folder);
  return bavail * bsize;
};

/** Deletes folders in a thread of its own: hundreds of thousands of files hold up nothing else. */
export async function empty(folders: ReadonlyArray<string>): Promise<number> {
  const at = NodePath.dirname(folders[0]!);
  const before = await freeAt(at);
  await new Promise<void>((ok, no) => {
    new NodeWorkerThreads.Worker(beside("emptying"), { workerData: folders })
      .on("error", no)
      .on("exit", () => ok());
  });
  return Math.max(0, (await freeAt(at)) - before);
}

/** The copies in this folder: `project/copy`. What was still being deleted is named apart. */
export async function copiesIn(root: string): Promise<{ copies: string[]; going: string[] }> {
  const inside = async (folder: string) => {
    try {
      const found = await NodeFSP.readdir(folder, { withFileTypes: true });
      return found.filter((one) => one.isDirectory()).map((one) => NodePath.join(folder, one.name));
    } catch (error) {
      // Nobody made a copy yet.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const all = (await Promise.all((await inside(root)).map(inside))).flat();
  const isGoing = (folder: string) => NodePath.basename(folder).startsWith(GOING);
  return { copies: all.filter((one) => !isGoing(one)), going: all.filter(isGoing) };
}

/** Whether everything in this commit is in one of these already, however it got there. */
export async function landed(
  project: string,
  head: string,
  into: ReadonlyArray<string>,
): Promise<boolean> {
  for (const name of into) {
    // Merging it would change nothing. That also sees commits that were squashed into one.
    const [merged, there] = await Promise.all([
      git(project, ["merge-tree", "--write-tree", name, head], { fine: [0, 1, 128] }),
      git(project, ["rev-parse", "--verify", "--quiet", `${name}^{tree}`], { fine: [0, 1, 128] }),
    ]);
    if (there !== "" && merged.split("\n")[0] === there.trim()) return true;
  }
  return false;
}

/** Runs a project's own setup command in a new copy and gives how it ended. */
export function setUp(input: {
  readonly command: string;
  readonly folder: string;
  readonly env: Readonly<Record<string, string>>;
  readonly said: (words: string) => void;
}): { readonly ended: Promise<number | null>; readonly stop: () => void } {
  // The person's own command for this project, stopped together with the answer.
  const child = NodeChildProcess.spawn(input.env["SHELL"] ?? "/bin/sh", ["-lc", input.command], {
    cwd: input.folder,
    env: input.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", input.said);
  child.stderr.setEncoding("utf8").on("data", input.said);
  return {
    ended: new Promise((ok, no) => {
      child.on("error", no);
      child.on("close", ok);
    }),
    stop: () => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
        signalAll(child.pid, "SIGTERM");
    },
  };
}
