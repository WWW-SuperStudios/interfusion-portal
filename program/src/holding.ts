/**
 * One program looks after the computers of a person at a time. Interfusion takes over from Portal
 * alone, which steps aside and goes on by itself once Interfusion is gone. A command asks whoever
 * it is, so it never has to know.
 */
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DATA_FOLDERS, isDataFolder } from "../lib/shared/dataFolder.ts";

import type { Shelf } from "./computers.ts";
import { Keys } from "./keys.ts";
import { lines } from "./link.ts";
import { type Holder, holderOf, PORTAL_FOLDER, PortalFile } from "./portalFile.ts";
import { Refused } from "./refused.ts";

/** What a command says on its way: words to print, or how it ended. */
export type Told =
  | { readonly say: string }
  | { readonly note: string }
  | { readonly json: unknown }
  | { readonly refused: string }
  | { readonly exit: number };

/** Portal's own folder, unless somebody tries it out with another one. */
export const usualFolder = (): string => NodePath.join(NodeOS.userInfo().homedir, PORTAL_FOLDER);

/**
 * Where Interfusion with this data folder keeps its computers: in the folder Portal alone uses too,
 * for the app a person has. A copy for development or practice has one of its own.
 */
export function folderFor(home: string): string {
  const own = NodePath.basename(NodePath.resolve(home));
  const shared = isDataFolder(home) && own !== DATA_FOLDERS.devApp;
  return shared ? usualFolder() : NodePath.join(home, "portal");
}

/** Asks whoever holds the folder. Its answer comes line by line. */
export async function* ask(
  holder: Holder,
  body: Readonly<Record<string, unknown>>,
  gone?: AbortSignal,
): AsyncGenerator<Told> {
  const { token } = new Keys(holder.key).make("use");
  const answer = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    const request = NodeHttp.request(
      `${holder.address}/portal`,
      {
        method: "POST",
        ...(gone === undefined ? {} : { signal: gone }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      },
      resolve,
    );
    request.once("error", (cause) =>
      reject(new Refused(`${holder.name} does not answer at ${holder.address}.`, { cause })),
    );
    request.end(JSON.stringify(body));
  });
  if (answer.statusCode !== 200) {
    answer.resume();
    throw new Refused(
      answer.statusCode === 401
        ? `${holder.name} does not know this key.`
        : `${holder.name} answered ${answer.statusCode}.`,
    );
  }
  yield* lines<Told>(answer);
}

// Portal said that it steps aside; it has only its lines to close.
export const STEPS_ASIDE_MS = 20_000;

/** Holds the folder for Interfusion, or says who does and goes on doing so. */
export async function takeOver(folder: string, id: string): Promise<PortalFile | Holder> {
  const free = PortalFile.open(folder, id, 0);
  if (free !== null) return free;
  const holder = holderOf(folder);
  if (holder?.kind === "alone")
    for await (const told of ask(holder, { do: "step-aside" }))
      if ("refused" in told) throw new Refused(told.refused);
  const file = PortalFile.open(folder, id, holder?.kind === "app" ? 0 : STEPS_ASIDE_MS);
  if (file !== null) return file;
  if (holder === null) throw new Error(`${folder} is held by a program that does not say which.`);
  return holder;
}

/** What stands in for the computers while another program looks after them. */
export const heldBy = ({ name }: Holder): Shelf => ({
  computers: () => [],
  invitations: () => [],
  forget: () => {},
  keep: () => {
    throw new Refused(`${name} looks after your computers on this one. Do it there.`);
  },
});
