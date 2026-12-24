/** What git says about a folder. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export class GitFailed extends Error {}

/** Runs git and gives what it printed. A code that is not expected is an error in git's words. */
export function git(
  folder: string,
  args: ReadonlyArray<string>,
  how: {
    readonly input?: string;
    readonly fine?: ReadonlyArray<number>;
    readonly env?: Readonly<Record<string, string>>;
    /** One character a byte, in and out, for names that are not proper text. */
    readonly bytes?: boolean;
    /** What git and its hooks say meanwhile, as it comes. */
    readonly heard?: (words: string) => void;
    /** Ends it early. Git then takes away what it had begun, which this waits for. */
    readonly stop?: AbortSignal;
  } = {},
): Promise<string> {
  const kind = how.bytes === true ? "latin1" : "utf8";
  return new Promise((ok, no) => {
    // A read of a moment; a job that takes long goes through the door.
    const child = NodeChildProcess.spawn("git", args, {
      cwd: folder,
      // Reading must never make an agent's own git command in this folder wait.
      // The person's git finds its own settings and keys by the environment it is used to.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...how.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Array<Buffer> = [];
    const words: Array<Buffer> = [];
    child.stdout.on("data", (part: Buffer) => out.push(part));
    child.stderr.on("data", (part: Buffer) => {
      words.push(part);
      how.heard?.(part.toString("utf8"));
    });
    const stop = () => void child.kill("SIGTERM");
    how.stop?.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => no(new GitFailed(`git could not start: ${error.message}`)));
    child.on("close", (code) => {
      how.stop?.removeEventListener("abort", stop);
      if (code !== null && (how.fine ?? [0]).includes(code)) ok(Buffer.concat(out).toString(kind));
      else
        no(new GitFailed(Buffer.concat(words).toString("utf8").trim() || `git ended (${code}).`));
    });
    // A git that ended before it read its input is no fault: how it ended says what happened.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") no(new GitFailed(`git took no input: ${error.message}`));
    });
    child.stdin.end(how.input ?? "", kind);
  });
}

/**
 * An address of a repository as another computer may know it: without a name, a password or a token
 * in it. Null for one that leads nowhere from there, such as a folder of this computer.
 */
export function withoutKeys(remote: string): string | null {
  // `name@host:owner/project`. A single letter is a disk of Windows.
  if (/^([\w.-]+@)?[\w.-]{2,}:(?!\/\/|:)/.test(remote)) return remote;
  if (!URL.canParse(remote)) return null;
  const url = new URL(remote);
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;
  // The name says who signs in over SSH. Over the web it is often the token itself.
  if (url.protocol !== "ssh:") url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}
/** Where a project comes from, as it may be told. Null when nobody said. */
export const originOf = async (folder: string): Promise<string | null> =>
  withoutKeys(
    (await git(folder, ["config", "--get", "remote.origin.url"], { fine: [0, 1] })).trim(),
  );

/** Whether this folder is in a repository: git looks up the same way, for a `.git` above it. */
export async function isRepository(folder: string): Promise<boolean> {
  for (let at = folder; ; at = NodePath.dirname(at)) {
    if (NodeFS.existsSync(NodePath.join(at, ".git"))) return true;
    if (NodePath.dirname(at) === at) return false;
  }
}

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface ChangedFile {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
}
export interface Status {
  readonly root: string;
  readonly branch: string | null;
  readonly origin: string | null;
  /** The branch others start from, as `origin/main`. */
  readonly usual: string | null;
  readonly files: ReadonlyArray<ChangedFile>;
  readonly upstream: {
    readonly name: string | null;
    readonly ahead: number;
    readonly behind: number;
  } | null;
  /** What this branch holds over the usual one, when it is another. */
  readonly over: {
    readonly commits: number;
    readonly insertions: number;
    readonly deletions: number;
  } | null;
}

export const counts = (numstat: string): Array<ChangedFile> => {
  const parts = numstat.split("\0");
  const files: Array<ChangedFile> = [];
  for (let at = 0; at < parts.length; at += 1) {
    const [added, removed, path] = parts[at]!.split("\t");
    if (added === undefined || removed === undefined || path === undefined) continue;
    // A renamed file has an empty name here and its old and new one in the next two parts.
    const name = path === "" ? parts[(at += 2)]! : path;
    // Git writes "-" for a file that is not text.
    files.push({ path: name, insertions: Number(added) || 0, deletions: Number(removed) || 0 });
  }
  return files;
};

const lines = async (file: string) => {
  let bytes: Buffer;
  try {
    bytes = await NodeFS.promises.readFile(file);
  } catch (error) {
    // Gone since git named it: the watch is about to ask again.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  return bytes.includes(0) ? 0 : bytes.toString("latin1").split("\n").length - 1;
};

export async function usualBranch(folder: string): Promise<string | null> {
  const said = await git(
    folder,
    ["for-each-ref", "--format=%(refname) %(symref:short)", "refs/remotes/origin"],
    {},
  );
  const refs = said.trim().split("\n");
  const head = refs.find((line) => line.startsWith("refs/remotes/origin/HEAD "));
  if (head !== undefined) return head.split(" ")[1]!;
  for (const name of ["main", "master"])
    if (refs.some((line) => line.trim() === `refs/remotes/origin/${name}`)) return `origin/${name}`;
  return null;
}

/** Null when the folder is in no repository. */
export async function status(folder: string): Promise<Status | null> {
  if (!(await isRepository(folder))) return null;
  const [root, said, remotes, usual] = await Promise.all([
    git(folder, ["rev-parse", "--show-toplevel"]),
    git(folder, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"]),
    git(folder, ["config", "--get-regexp", "^remote\\.origin\\.url$"], { fine: [0, 1] }),
    usualBranch(folder),
  ]);
  const top = root.trim();
  const heads = new Map<string, string>();
  const added: Array<string> = [];
  for (const line of said.split("\0")) {
    const head = /^# (branch\.\S+) (.*)$/.exec(line);
    if (head) heads.set(head[1]!, head[2]!);
    else if (line.startsWith("? ")) added.push(line.slice(2));
  }
  const first = heads.get("branch.oid") === "(initial)";
  const branch = heads.get("branch.head") === "(detached)" ? null : heads.get("branch.head")!;
  const [ahead, behind] = (heads.get("branch.ab") ?? "").split(" ").map(Number);
  const other = usual !== null && !first && branch !== usual.replace(/^origin\//, "");
  const [changed, fresh, over] = await Promise.all([
    git(folder, ["diff", "--numstat", "-z", first ? EMPTY_TREE : "HEAD"]).then(counts),
    Promise.all(
      added.map(async (path) => ({
        path,
        insertions: await lines(NodePath.join(top, path)),
        deletions: 0,
      })),
    ),
    other
      ? Promise.all([
          git(folder, ["rev-list", "--count", `${usual}..HEAD`]),
          git(folder, ["diff", "--numstat", "-z", `${usual}...HEAD`]).then(counts),
        ])
      : null,
  ]);
  return {
    root: top,
    branch,
    origin: remotes.trim().split(" ")[1] ?? null,
    usual,
    files: [...changed, ...fresh].toSorted((a, b) => a.path.localeCompare(b.path)),
    upstream: heads.has("branch.ab")
      ? {
          name: heads.get("branch.upstream") ?? null,
          ahead: ahead!,
          behind: -behind!,
        }
      : null,
    over:
      over === null
        ? null
        : {
            commits: Number(over[0]),
            insertions: over[1].reduce((sum, file) => sum + file.insertions, 0),
            deletions: over[1].reduce((sum, file) => sum + file.deletions, 0),
          },
  };
}

/** Where git keeps the branch and index of a chat's own copy: with the project, not in the copy. */
function elsewhere(folder: string): string | null {
  const mark = NodePath.join(folder, ".git");
  if (!NodeFS.statSync(mark, { throwIfNoEntry: false })?.isFile()) return null;
  return NodeFS.readFileSync(mark, "utf8")
    .replace(/^gitdir: /, "")
    .trim();
}

interface Watched {
  readonly heard: Set<() => void>;
  /** Empty while the folder is away. */
  watch: ReadonlyArray<NodeFS.FSWatcher>;
}

/** Tells when something that git would notice changed in a folder. One watch, however many ask. */
export class Watches {
  readonly #open = new Map<string, Watched>();
  readonly #fault: (words: string, cause: unknown) => void;
  constructor(fault: (words: string, cause: unknown) => void) {
    this.#fault = fault;
  }

  on(folder: string, heard: () => void): () => void {
    let one = this.#open.get(folder);
    if (one === undefined) {
      one = { heard: new Set(), watch: [] };
      this.#open.set(folder, one);
      this.#start(folder, one);
    }
    const { heard: all } = one;
    all.add(heard);
    return () => {
      all.delete(heard);
      if (all.size > 0) return;
      for (const each of one.watch) each.close();
      if (this.#open.get(folder) === one) this.#open.delete(folder);
    };
  }

  /** The folders somebody looks at now. */
  folders(): ReadonlyArray<string> {
    return [...this.#open.keys()];
  }

  /** Interfusion itself did something there that the watch may not see. */
  touched(folder: string): void {
    for (const heard of this.#open.get(folder)?.heard ?? []) heard();
  }

  /** The folder went away, or came back. */
  moved(folder: string, there: boolean): void {
    const one = this.#open.get(folder);
    if (one === undefined || there === one.watch.length > 0) return;
    for (const each of one.watch) each.close();
    one.watch = [];
    if (there) this.#start(folder, one);
    for (const heard of one.heard) heard();
  }

  #start(folder: string, one: Watched): void {
    if (!NodeFS.existsSync(folder)) return;
    const tell = () => {
      for (const heard of one.heard) heard();
    };
    const files = NodeFS.watch(folder, { recursive: true }, (_event, name) => {
      // Git's own bookkeeping, states Interfusion keeps and installed packages mean nothing here.
      if (
        name !== null &&
        /(^|[\\/])(node_modules|\.git[\\/](?!HEAD$|index$|refs(?![\\/]interfusion)))/.test(name)
      )
        return;
      tell();
    });
    const git = elsewhere(folder);
    one.watch = [
      files,
      ...(git === null
        ? []
        : [
            NodeFS.watch(git, (_event, name) => {
              if (name === "HEAD" || name === "index") tell();
            }),
          ]),
    ];
    for (const each of one.watch)
      each.on("error", (error) => {
        this.#fault(`Changes in ${folder} are no longer seen`, error);
        this.#open.delete(folder);
      });
  }
}

export interface Ref {
  readonly name: string;
  /** The remote it is on, or null for a branch of this computer. */
  readonly remote: string | null;
  readonly upstream: string | null;
  readonly current: boolean;
  readonly usual: boolean;
  /** The other folder this branch is open in. */
  readonly folder: string | null;
}

/** Every branch, the ones worked in last first. */
export async function refs(folder: string): Promise<Array<Ref>> {
  const [said, usual, places] = await Promise.all([
    git(folder, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname)%00%(upstream:short)%00%(HEAD)%00%(worktreepath)%00%(symref)",
      "refs/heads",
      "refs/remotes",
    ]),
    usualBranch(folder),
    git(folder, ["rev-parse", "--show-toplevel"]),
  ]);
  return said.split("\n").flatMap((line) => {
    const [ref, upstream, head, place, stands] = line.split("\0");
    // `origin/HEAD` only says which one is usual.
    if (ref === undefined || ref === "" || stands !== "") return [];
    const local = ref.startsWith("refs/heads/");
    const name = ref.replace(/^refs\/(heads|remotes)\//, "");
    return [
      {
        name,
        remote: local ? null : name.split("/")[0]!,
        upstream: upstream || null,
        current: head === "*",
        usual:
          usual === null
            ? name === "main" || name === "master"
            : usual === name || (local && usual === `origin/${name}`),
        folder: place && place !== places.trim() ? place : null,
      },
    ];
  });
}

/** Whose changes Git writes down. */
export interface Committer {
  readonly name: string;
  readonly email: string;
}
const setting = async (name: string) =>
  (await git(NodeOS.homedir(), ["config", "--global", name], { fine: [0, 1] })).trim();
/** The person as their Git knows them on this computer, or undefined when it does not. */
export async function whoCommits(): Promise<Committer | undefined> {
  const [name, email] = await Promise.all([setting("user.name"), setting("user.email")]);
  return name === "" || email === "" ? undefined : { name, email };
}
/**
 * Git on a new computer knows nobody, and refuses to commit. One that knows somebody keeps it. What
 * is written here is marked, so that it can be taken out again with the rest (`portal.sh remove`).
 */
export async function commitsAs({ name, email }: Committer): Promise<void> {
  if ((await setting("user.email")) !== "") return;
  const write = (key: string, value: string) =>
    git(NodeOS.homedir(), ["config", "--global", key, value]);
  if ((await setting("user.name")) === "") {
    await write("interfusion.gave-name", name);
    await write("user.name", name);
  }
  await write("interfusion.gave-email", email);
  await write("user.email", email);
}
