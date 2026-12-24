/**
 * What people add to a message. A file waits in `waiting` until the message is sent and is kept for
 * good from then on, so taking one off a draft never takes it out of a chat.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Attached } from "./model.ts";
import { Refused } from "./refused.ts";

/** A draft may lie this long before its files are given up. */
// A draft nobody sent for a month is given up; nothing says when somebody forgot one.
const WAITS_MS = 30 * 24 * 60 * 60_000;

const named = (id: string) => {
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Refused(`${id} is no name of a file here.`);
  return id;
};

export class Attachments {
  readonly folder: string;
  readonly #waiting: string;

  constructor(folder: string) {
    this.folder = folder;
    this.#waiting = NodePath.join(folder, "waiting");
    NodeFS.mkdirSync(this.#waiting, { recursive: true, mode: 0o700 });
    for (const name of NodeFS.readdirSync(this.#waiting)) {
      const file = NodePath.join(this.#waiting, name);
      if (NodeFS.statSync(file).mtimeMs < Date.now() - WAITS_MS) NodeFS.unlinkSync(file);
    }
  }

  newId(): string {
    return `file_${NodeCrypto.randomUUID()}`;
  }

  /** Where a file is now, sent or not, or null when there is none. */
  find(id: string): string | null {
    return (
      [this.folder, this.#waiting]
        .map((folder) => NodePath.join(folder, named(id)))
        .find((file) => NodeFS.existsSync(file)) ?? null
    );
  }

  put(id: string, bytes: Uint8Array): void {
    const file = NodePath.join(this.#waiting, named(id));
    NodeFS.writeFileSync(`${file}.part`, bytes, { mode: 0o600 });
    NodeFS.renameSync(`${file}.part`, file);
  }

  /** Takes a file that belongs to a message already, from the computer the message was written on. */
  take(id: string, bytes: Uint8Array): void {
    this.put(id, bytes);
    NodeFS.renameSync(NodePath.join(this.#waiting, named(id)), NodePath.join(this.folder, id));
  }

  /** Keeps a file for good, now that its message is sent. */
  keep({ id, name }: Attached): void {
    const found = this.find(id);
    if (found === null) throw new Refused(`${name} is no longer here. Add it again.`);
    NodeFS.renameSync(found, NodePath.join(this.folder, id));
  }

  /** Deletes a file that was sent, now that its chat is gone. */
  forget(id: string): void {
    NodeFS.rmSync(NodePath.join(this.folder, named(id)), { force: true });
  }

  /** Lets go of a file that was never sent. */
  drop(id: string): void {
    NodeFS.rmSync(NodePath.join(this.#waiting, named(id)), { force: true });
  }
}
