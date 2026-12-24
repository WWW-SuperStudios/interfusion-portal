/**
 * Portal as a set of files, and how a computer that runs it alone gets another one: from home, over
 * the line they have. Its name is made of its bytes, so both know whether they run the same. The new
 * one stands beside the old and is tried first. It stays only once home has spoken with it; until
 * then the script that starts it (`start.sh`) goes back to the one before.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { Refused } from "./refused.ts";

/** Beside the files: what they are, and which Node runs them. */
export const ABOUT_FILE = "program.json";
interface About {
  readonly version: string;
  /** The oldest Node it runs with. */
  readonly node: string;
}
export interface Program extends About {
  readonly id: string;
  readonly files: Readonly<Record<string, Buffer>>;
}
/** Folders in a program are its own; no name leads out of it. */
const NAME = /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/;
/** An id is a name of a folder too. */
const ID = /^[0-9a-f]{32}$/;

const idOf = (files: Program["files"]): string => {
  const all = NodeCrypto.createHash("sha256");
  for (const name of Object.keys(files).toSorted()) {
    all.update(`${name}\0${files[name]!.length}\0`);
    all.update(files[name]!);
  }
  return all.digest("hex").slice(0, 32);
};

/** The program in a folder, without the maps that only help to read a fault. */
export function programIn(folder: string): Program {
  const files: Record<string, Buffer> = {};
  // Folder by folder: a packed app answers only the plainest questions about what is in it.
  const read = (at: string, under: string): void => {
    for (const one of NodeFS.readdirSync(at, { withFileTypes: true })) {
      const file = NodePath.join(at, one.name);
      if (one.isDirectory()) read(file, `${under}${one.name}/`);
      else if (one.isFile() && !one.name.endsWith(".map"))
        files[`${under}${one.name}`] = NodeFS.readFileSync(file);
    }
  };
  read(folder, "");
  const about = files[ABOUT_FILE];
  if (about === undefined) throw new Error(`${folder} holds no Portal: ${ABOUT_FILE} is missing.`);
  return { ...(JSON.parse(about.toString("utf8")) as About), id: idOf(files), files };
}

export const packed = ({ id, files }: Program): Buffer =>
  NodeZlib.gzipSync(
    JSON.stringify({
      id,
      files: Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [name, bytes.toString("base64")]),
      ),
    }),
  );

/** Reads what came, and refuses it unless it is what it says it is. */
function unpacked(bytes: Buffer): Program {
  const said = JSON.parse(NodeZlib.gunzipSync(bytes).toString("utf8")) as {
    readonly id: string;
    readonly files: Readonly<Record<string, string>>;
  };
  const files = Object.fromEntries(
    Object.entries(said.files).map(([name, text]) => {
      if (!NAME.test(name)) throw new Refused(`A program has no file named ${name}.`);
      return [name, Buffer.from(text, "base64")] as const;
    }),
  );
  if (!ID.test(said.id) || idOf(files) !== said.id)
    throw new Refused("The new Portal did not arrive whole. Nothing was changed.");
  const about = JSON.parse(files[ABOUT_FILE]!.toString("utf8")) as About;
  return { ...about, id: said.id, files };
}

const numbers = (version: string) => version.replace(/^v/, "").split(".").map(Number);
const older = (one: string, other: string): boolean => {
  const [a, b] = [numbers(one), numbers(other)];
  const at = a.findIndex((part, n) => part !== (b[n] ?? 0));
  return at !== -1 && a[at]! < (b[at] ?? 0);
};

/**
 * Where programs stand on a computer that runs Portal alone: `programs/<id>`, with `current` naming
 * the one that runs. `trial` is there while a new one is tried; its first line is the one before.
 */
export class Programs {
  readonly #folder: string;

  constructor(folder: string) {
    this.#folder = folder;
  }

  #at(id: string): string {
    return NodePath.join(this.#folder, "programs", id);
  }
  get #trial(): string {
    return NodePath.join(this.#folder, "trial");
  }
  get current(): string {
    return NodePath.basename(NodeFS.readlinkSync(NodePath.join(this.#folder, "current")));
  }
  /** Whether this one is still being tried. */
  get tried(): boolean {
    return NodeFS.existsSync(this.#trial);
  }
  /** The one that did not work and was left again, by its id. */
  get failed(): string | null {
    const file = NodePath.join(this.#folder, "went-back");
    return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").trim() : null;
  }

  /** Puts a new one in place, to be started next. Refuses one that does not even begin here. */
  async take(bytes: Buffer): Promise<string> {
    const { id, node, files } = unpacked(bytes);
    if (older(process.version, node))
      throw new Refused(
        `The new Portal needs Node ${node}, and this computer has ${process.version}. Run \`interfusion-portal update\` there.`,
      );
    const was = this.current;
    if (id === was) return id;
    const folder = this.#at(id);
    NodeFS.rmSync(folder, { recursive: true, force: true });
    for (const [name, data] of Object.entries(files)) {
      const file = NodePath.join(folder, name);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(file, data, { mode: 0o600 });
    }
    const run = NodeUtil.promisify(NodeChildProcess.execFile);
    // A throwaway start of the new program, before it replaces this one.
    await run(process.execPath, [NodePath.join(folder, "main.mjs"), "check"]).catch(
      (error: Error & { readonly stderr?: string }) => {
        NodeFS.rmSync(folder, { recursive: true, force: true });
        const why = error.stderr?.trim() || error.message;
        throw new Refused(`The new Portal does not start there, so the old one stays:\n${why}`);
      },
    );
    NodeFS.rmSync(NodePath.join(this.#folder, "went-back"), { force: true });
    NodeFS.writeFileSync(this.#trial, `${was}\n`);
    this.#point(id);
    return id;
  }

  /** Home spoke with it, so it stays. Older ones but the last go. */
  keep(): void {
    if (!this.tried) return;
    const was = NodeFS.readFileSync(this.#trial, "utf8").trim();
    NodeFS.rmSync(this.#trial);
    NodeFS.rmSync(NodePath.join(this.#folder, "tries"), { force: true });
    const here = new Set([was, this.current]);
    for (const id of NodeFS.readdirSync(NodePath.join(this.#folder, "programs")))
      if (!here.has(id)) NodeFS.rmSync(this.#at(id), { recursive: true, force: true });
  }

  /** Leaves the one that is tried, for the one before. */
  leave(): void {
    const was = NodeFS.readFileSync(this.#trial, "utf8").trim();
    NodeFS.writeFileSync(NodePath.join(this.#folder, "went-back"), `${this.current}\n`);
    this.#point(was);
    NodeFS.rmSync(this.#trial);
    NodeFS.rmSync(NodePath.join(this.#folder, "tries"), { force: true });
  }

  #point(id: string): void {
    const link = NodePath.join(this.#folder, "current");
    const next = `${link}.next`;
    NodeFS.rmSync(next, { force: true });
    NodeFS.symlinkSync(NodePath.join("programs", id), next);
    NodeFS.renameSync(next, link);
  }
}
