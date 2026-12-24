import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

/**
 * The server's ownership lock in its state directory (`<home>/userdata`): an exclusive
 * transaction a running server holds for its lifetime (apps/core/src/owner.ts).
 */
export const SERVER_OWNERSHIP_LOCK_FILE = "server-owner.sqlite";

/** Beside the lock: who holds it and what it is busy with. Written by the holder alone. */
const SERVER_OWNER_FILE = "server-owner.json";

export interface ServerOwner {
  readonly pid: number;
  /** What a person knows it as: the app's name, or the command that started it. */
  readonly name: string;
  /** The desktop app it belongs to, if one started it. */
  readonly appPid?: number;
  /** Work on the data that must end before another process may open it. */
  readonly busy?: { readonly with: "copy" | "upgrade"; readonly done: string };
}

/** Null when no holder wrote one. It outlives a killed holder, so ask it only while the lock is held. */
export const readServerOwner = (stateDir: string): ServerOwner | null => {
  const file = NodePath.join(stateDir, SERVER_OWNER_FILE);
  try {
    return JSON.parse(NodeFS.readFileSync(file, "utf8")) as ServerOwner;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${file}: ${String(cause)}`, { cause });
  }
};

export const writeServerOwner = (stateDir: string, owner: ServerOwner): void => {
  const file = NodePath.join(stateDir, SERVER_OWNER_FILE);
  NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(owner));
  NodeFS.renameSync(`${file}.tmp`, file);
};

export const removeServerOwner = (stateDir: string): void =>
  NodeFS.rmSync(NodePath.join(stateDir, SERVER_OWNER_FILE), { force: true });

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

/**
 * Whether a running process holds `file` in an exclusive transaction. Read-only and without
 * waiting, so it never creates the lock file; a missing or unreadable file reads as not held and
 * leaves the decision to the owner, which refuses a second start itself.
 */
export const isLockFileHeld = (file: string): boolean => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(file, { readOnly: true, timeout: 0 });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (cause) {
    return isSqliteBusy(cause);
  } finally {
    db?.close();
  }
};

/**
 * Holds `file` until the answer is closed or this program ends, however it ends: the lock is an open
 * transaction, so the system frees it. Waits that long for another holder, then answers null.
 */
export const holdLockFile = (file: string, waitMs: number): NodeSqlite.DatabaseSync | null => {
  const db = new NodeSqlite.DatabaseSync(file, { timeout: waitMs });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (cause) {
    db.close();
    if (isSqliteBusy(cause)) return null;
    throw cause;
  }
};

/** Whether a running server owns `stateDir`. */
export const isServerOwnershipLockHeld = (stateDir: string): boolean =>
  isLockFileHeld(NodePath.join(stateDir, SERVER_OWNERSHIP_LOCK_FILE));
