/**
 * How the files of a folder stood before and after an answer. Each state is a Git tree in the
 * folder's own repository, under a ref no branch list or push shows. The person's index, branch
 * and commits are never touched.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { counts, git, isRepository } from "./git.ts";
import { Refused } from "./refused.ts";

/** What one answer did: from one state to another, and only these files when others worked there. */
export interface Span {
  readonly from: string;
  readonly to: string;
  readonly only: ReadonlyArray<string> | null;
}

export interface Changed {
  readonly count: number;
  readonly added: number;
  readonly removed: number;
  /** The first of them by name. The rest can be asked for. */
  readonly first: ReadonlyArray<{
    readonly path: string;
    readonly added: number;
    readonly removed: number;
  }>;
}
/** As many files as a card in a chat lists. The states themselves know them all. */
const LISTED = 200;
/** A longer patch is cut at a line: a window has to draw all of it. */
export const PATCH_SIZE = 10_000_000;

/** Nobody's hooks run for what Interfusion keeps for itself. */
const QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "advice.addEmbeddedRepo=false"];

/** Works with an index of its own, which is gone afterwards. */
async function aside<A>(work: (index: string) => Promise<A>): Promise<A> {
  const index = NodePath.join(NodeOS.tmpdir(), `interfusion-${NodeCrypto.randomUUID()}.index`);
  try {
    return await work(index);
  } finally {
    await Promise.all([index, `${index}.lock`].map((file) => NodeFSP.rm(file, { force: true })));
  }
}

/** Fills an index with what the folder holds now, all of it or some paths, but for what git ignores. */
async function fill(
  folder: string,
  index: string,
  paths: ReadonlyArray<string> | null = null,
): Promise<string> {
  const own = (
    await git(folder, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).replace(/\n$/, "");
  try {
    // Git knows from its own index which files did not change, so it reads only the others.
    await NodeFSP.copyFile(own, index);
  } catch (error) {
    // Nothing was ever added here.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const env = { GIT_INDEX_FILE: index };
  if (paths !== null) {
    // A path that is neither here nor known to git has nothing to add, and is no error.
    await git(folder, ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], {
      env,
      input: paths.map((path) => `${path}\0`).join(""),
    });
    return (await git(folder, [...QUIET, "write-tree"], { env })).trim();
  }
  const without: Array<string> = [];
  for (let whole = false; !whole;) {
    try {
      await git(folder, [...QUIET, "add", "--all", "--", ".", ...without], { env });
      whole = true;
    } catch (error) {
      // A repository in here that has no commit yet has no state either: git cannot add it.
      const inner = /^error: '(.+)\/' does not have a commit checked out$/m.exec(
        (error as Error).message,
      );
      const left = inner === null ? null : `:(exclude,top,literal)${inner[1]}`;
      if (left === null || without.includes(left)) throw error;
      without.push(left);
    }
  }
  return (await git(folder, [...QUIET, "write-tree"], { env })).trim();
}

const top = async (folder: string) =>
  (await git(folder, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");

const keep = (folder: string, chatId: string, tree: string) =>
  git(folder, [...QUIET, "update-ref", `refs/interfusion/chats/${chatId}/${tree}`, tree]);

/** Lets go of every state kept for a chat. Git clears the files away itself, in its own time. */
export async function forget(folder: string, chatId: string): Promise<void> {
  if (!(await isRepository(folder))) return;
  const all = await git(folder, [
    "for-each-ref",
    "--format=delete %(refname)",
    `refs/interfusion/chats/${chatId}/`,
  ]);
  if (all !== "") await git(folder, [...QUIET, "update-ref", "--stdin"], { input: all });
}

/** Keeps how the files stand now, or gives null for a folder without Git. */
export async function take(folder: string, chatId: string): Promise<string | null> {
  if (!(await isRepository(folder))) return null;
  const tree = await aside((index) => fill(folder, index));
  await keep(folder, chatId, tree);
  return tree;
}

/** The files as they stand now, as one tree: all of them, or these paths over what is staged. */
export const now = (folder: string, paths: ReadonlyArray<string> | null = null): Promise<string> =>
  aside((index) => fill(folder, index, paths));

/** These files as git names them: from the top of the repository. */
async function named(folder: string, only: ReadonlyArray<string>): Promise<Set<string>> {
  const root = await top(folder);
  const real = await NodeFSP.realpath(folder);
  return new Set(
    only.map((one) => {
      const inside = NodePath.relative(folder, NodePath.resolve(folder, one));
      const path = NodePath.relative(root, NodePath.resolve(real, inside));
      return Buffer.from(path.split(NodePath.sep).join("/")).toString("latin1");
    }),
  );
}

/** Each file that differs between two states, as git's index takes the second one of it. */
async function differ(folder: string, from: string, to: string): Promise<Map<string, string>> {
  const said = await git(
    folder,
    ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", from, to],
    { bytes: true },
  );
  const parts = said.split("\0");
  const files = new Map<string, string>();
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const [, mode, , object] = parts[at]!.split(" ");
    files.set(parts[at + 1]!, `${mode} ${object}\t${parts[at + 1]!}\0`);
  }
  return files;
}

/** One state, with the files that these spans changed as another state has them. */
async function mixed(
  folder: string,
  base: string,
  other: string,
  spans: ReadonlyArray<Span>,
): Promise<string> {
  const touched = new Set<string>();
  for (const { from, to, only } of spans) {
    const names = new Set((await differ(folder, from, to)).keys());
    const mine = only === null ? null : await named(folder, only);
    for (const name of names) if (mine === null || mine.has(name)) touched.add(name);
  }
  const lines = [...(await differ(folder, base, other))].flatMap(([path, line]) =>
    touched.has(path) ? [line] : [],
  );
  if (lines.length === 0) return base;
  return aside(async (index) => {
    const env = { GIT_INDEX_FILE: index };
    await git(folder, ["read-tree", base], { env });
    await git(folder, [...QUIET, "update-index", "-z", "--index-info"], {
      env,
      input: lines.join(""),
      bytes: true,
    });
    return (await git(folder, ["write-tree"], { env })).trim();
  });
}

/** The first and the last state of some answers, with nothing in it that others did. */
async function ends(folder: string, spans: ReadonlyArray<Span>) {
  const from = spans[0]!.from;
  const last = spans.at(-1)!.to;
  const whole = spans.length === 1 && spans[0]!.only === null;
  return { from, to: whole ? last : await mixed(folder, from, last, spans) };
}

/** Which files some answers in a row changed. */
export async function changed(folder: string, spans: ReadonlyArray<Span>): Promise<Changed> {
  const { from, to } = await ends(folder, spans);
  const files = counts(await git(folder, ["diff-tree", "-r", "-M", "--numstat", "-z", from, to]));
  const sum = (of: "insertions" | "deletions") => files.reduce((all, one) => all + one[of], 0);
  return {
    count: files.length,
    added: sum("insertions"),
    removed: sum("deletions"),
    first: files
      .toSorted((a, b) => a.path.localeCompare(b.path))
      .slice(0, LISTED)
      .map(({ path, insertions, deletions }) => ({ path, added: insertions, removed: deletions })),
  };
}

/** The changes themselves, as a patch. */
export async function patch(
  folder: string,
  spans: ReadonlyArray<Span>,
  ignoreSpace: boolean,
): Promise<{ readonly patch: string; readonly cut: boolean }> {
  const { from, to } = await ends(folder, spans);
  const said = await git(folder, [
    "diff-tree",
    "-r",
    "-p",
    "-M",
    "--no-ext-diff",
    "--no-textconv",
    ...(ignoreSpace ? ["--ignore-all-space", "--ignore-blank-lines"] : []),
    from,
    to,
  ]);
  return said.length <= PATCH_SIZE
    ? { patch: said, cut: false }
    : { patch: said.slice(0, said.lastIndexOf("\n", PATCH_SIZE)), cut: true };
}

/** A state to put back, and what may be written for it. */
export interface PutBack {
  readonly folder: string;
  readonly chatId: string;
  readonly to: string;
  readonly spans: ReadonlyArray<Span>;
  readonly since: string | null;
}

export interface Moved {
  /** How the files stood right before, and right after. */
  readonly was: string;
  readonly now: string;
}

/**
 * Puts the files that some answers changed back to how they were in one state. Everything else in
 * the folder stays. Git itself writes the files, and writes none when one changed at that moment.
 * With `since`, a file that is no longer as it was then stops all of it.
 */
export async function put({ folder, chatId, to, spans, since }: PutBack): Promise<Moved> {
  return aside(async (index) => {
    const was = await fill(folder, index);
    if (since !== null) {
      const other = await mixed(folder, was, since, spans);
      const [name] = (await differ(folder, was, other)).keys();
      if (name !== undefined)
        throw new Refused(
          `${Buffer.from(name, "latin1").toString()} was changed since. Save it somewhere or undo that change first.`,
        );
    }
    const now = await mixed(folder, was, to, spans);
    // Both are kept before anything is written, so nothing on the disk is ever the only copy.
    await keep(folder, chatId, was);
    await keep(folder, chatId, now);
    if (now !== was)
      await git(await top(folder), [...QUIET, "read-tree", "-m", "-u", was, now], {
        env: { GIT_INDEX_FILE: index },
      });
    return { was, now };
  });
}

/** What another computer is asked for, and what it answers. */
export type StatesAsk =
  | { readonly what: "take"; readonly folder: string; readonly chatId: string }
  | { readonly what: "changed"; readonly folder: string; readonly spans: ReadonlyArray<Span> }
  | {
      readonly what: "patch";
      readonly folder: string;
      readonly spans: ReadonlyArray<Span>;
      readonly ignoreSpace: boolean;
    }
  | ({ readonly what: "put" } & PutBack);
export const answerStates = (ask: StatesAsk) => {
  switch (ask.what) {
    case "take":
      return take(ask.folder, ask.chatId);
    case "changed":
      return changed(ask.folder, ask.spans);
    case "patch":
      return patch(ask.folder, ask.spans, ask.ignoreSpace);
    case "put":
      return put(ask);
  }
};

/** The states of folders here and on other computers, one after the other in each folder. */
export class States {
  readonly #far: (place: string, ask: StatesAsk) => Promise<unknown>;
  readonly #last = new Map<string, Promise<unknown>>();
  constructor(far: (place: string, ask: StatesAsk) => Promise<unknown>) {
    this.#far = far;
  }

  take(place: string | null, folder: string, chatId: string): Promise<string | null> {
    return this.#inTurn(place, folder, { what: "take", folder, chatId });
  }

  put(place: string | null, one: PutBack): Promise<Moved> {
    return this.#inTurn(place, one.folder, { what: "put", ...one });
  }

  changed(place: string | null, folder: string, spans: ReadonlyArray<Span>): Promise<Changed> {
    return this.#ask(place, { what: "changed", folder, spans });
  }

  patch(
    place: string | null,
    folder: string,
    spans: ReadonlyArray<Span>,
    ignoreSpace: boolean,
  ): Promise<{ readonly patch: string; readonly cut: boolean }> {
    return this.#ask(place, { what: "patch", folder, spans, ignoreSpace });
  }

  #ask<A>(place: string | null, ask: StatesAsk): Promise<A> {
    return (place === null ? answerStates(ask) : this.#far(place, ask)) as Promise<A>;
  }

  /** The end of one answer is looked at before the next one can write. */
  #inTurn<A>(place: string | null, folder: string, ask: StatesAsk): Promise<A> {
    const key = `${place ?? ""}|${folder}`;
    const before = this.#last.get(key);
    const mine = (async () => {
      // However that one ended, it told whoever asked for it.
      if (before !== undefined) await Promise.allSettled([before]);
      return this.#ask<A>(place, ask);
    })();
    this.#last.set(key, mine);
    const done = () => {
      if (this.#last.get(key) === mine) this.#last.delete(key);
    };
    mine.then(done, done);
    return mine;
  }
}
