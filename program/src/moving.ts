/** Commits on their way between two computers: only what the other one lacks, checked by git. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import { git } from "./git.ts";

/** Where a commit is kept while it is wanted, so git never cleans it up. */
export const keptAt = (chatId: string) => `refs/interfusion/${chatId.replaceAll(/[^\w-]/g, "-")}`;

export const commitOf = (folder: string, name: string): Promise<string> =>
  git(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).then(
    (said) => said.trim(),
  );
/** Those of these commits that are here. One question for all: a repository can have thousands. */
export const commitsHere = async (
  folder: string,
  commits: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  if (commits.length === 0) return [];
  const said = await git(
    folder,
    ["cat-file", "--batch-check=%(objecttype) %(objectname)", "--buffer"],
    { input: `${commits.join("\n")}\n` },
  );
  return said.split("\n").flatMap((line) => (line.startsWith("commit ") ? [line.slice(7)] : []));
};
/** The commits a repository has names for, or those of these names. All that leads to them is there too. */
export const tips = (
  folder: string,
  names: ReadonlyArray<string> = [],
): Promise<ReadonlyArray<string>> =>
  git(folder, ["for-each-ref", "--format=%(objectname)", ...names]).then((said) => [
    ...new Set(said.split("\n").filter((line) => line !== "")),
  ]);

/** A file of its own for as long as `work` takes. */
export async function through<A>(root: string, work: (file: string) => Promise<A>): Promise<A> {
  const file = NodePath.join(root, `${NodeCrypto.randomUUID()}.bundle`);
  await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
  try {
    return await work(file);
  } finally {
    await NodeFSP.rm(file, { force: true });
  }
}

/** Writes what leads to `ref` and none of `had`, or answers false when they have it all. */
export async function pack(
  folder: string,
  ref: string,
  had: ReadonlyArray<string>,
  file: string,
): Promise<boolean> {
  const both = (await commitsHere(folder, had)).map((commit) => `^${commit}`);
  const input = [ref, ...both, ""].join("\n");
  const more = await git(folder, ["rev-list", "--max-count=1", "--stdin"], { input });
  if (more.trim() === "") return false;
  await git(folder, ["bundle", "create", "--quiet", file, "--stdin"], { input });
  return true;
}

/** Takes what came in and gives it a name here. Git refuses it when anything is missing. */
export async function unpack(
  folder: string,
  bytes: NodeJS.ReadableStream,
  file: string,
  names: string,
): Promise<void> {
  await NodeStreamPromises.pipeline(bytes, NodeFS.createWriteStream(file, { mode: 0o600 }));
  await git(folder, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, names]);
}
