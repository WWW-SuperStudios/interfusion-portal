/** Portal without Interfusion: it looks after the computers until Interfusion takes over, and again after it. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import { Attachments } from "./attachments.ts";
import { Awake } from "./awake.ts";
import { Commands } from "./commands.ts";
import { Environment } from "./environment.ts";
import { type Here, readHere, SealedSpace, writeHere } from "./here.ts";
import { type Holder, holderOf, lockOf, PortalFile } from "./portalFile.ts";
import { STEPS_ASIDE_MS, usualFolder } from "./holding.ts";
import { History, HistoryFile } from "./history.ts";
import { Home } from "./home.ts";
import { serveHere } from "./httpHere.ts";
import { Keys } from "./keys.ts";
import { Knowing } from "./knowing.ts";
import { LINK_PORT } from "./link.ts";
import { Machine } from "./machine.ts";
import type { Agent } from "./model.ts";
import { programIn, Programs } from "./program.ts";
import { ready } from "./ready.ts";
import { Rooms } from "./rooms.ts";
import { Runs, typedByPerson } from "./runs.ts";
import { Signing } from "./signing.ts";
import { SignInTokens } from "./signInTokens.ts";
import { isLockFileHeld } from "../lib/shared/serverOwnershipLock.ts";

export interface AloneInput {
  readonly folder: string;
  readonly version: string;
  /** Where the others find this computer. Another one than the usual only for a second try on one computer. */
  readonly linkPort?: number;
  /** The folder this program and older ones stand in, when it was installed. */
  readonly programs: Programs | null;
  /** This program's own files. */
  readonly files: string;
  /** Ends this program, to be started again on what is on disk. */
  readonly again: () => void;
}

/** A new program that home never speaks with is left again. */
// Home calls within seconds when it is there; when it sleeps, going back costs nothing.
const TRIED_MS = 3 * 60_000;
// Interfusion says that it goes by taking its card away; this is for one that was killed.
const LOOK_AGAIN_MS = 30_000;

const fault = (words: string, cause: unknown) => console.error(`[portal] ${words}:`, cause);

/** Runs until this program ends. While Interfusion looks after the folder, it waits. */
export async function alone(input: AloneInput, ends: AbortSignal): Promise<void> {
  while (!ends.aborted) {
    const id =
      PortalFile.idIn(input.folder) ?? readHere(input.folder)?.id ?? NodeCrypto.randomUUID();
    const file = PortalFile.open(input.folder, id, 0);
    if (file === null) {
      const holder = holderOf(input.folder);
      if (holder?.kind === "alone")
        throw new Error(`Portal runs already for ${input.folder} (pid ${holder.pid}).`);
      console.log(`[portal] ${holder?.name ?? "Another program"} looks after the computers now.`);
      await until(input.folder, holder, ends);
      continue;
    }
    if (await looksAfter(input, file, id, ends)) await handedOver(input.folder, ends);
  }
}

/** Until whoever asked for the folder has it, so that this program does not take it back first. */
async function handedOver(folder: string, ends: AbortSignal): Promise<void> {
  const last = Date.now() + STEPS_ASIDE_MS;
  while (!ends.aborted && Date.now() < last && !isLockFileHeld(lockOf(folder)))
    await NodeTimersPromises.setTimeout(100);
}

/** Until nobody holds the folder any more. */
async function until(folder: string, holder: Holder | null, ends: AbortSignal): Promise<void> {
  const free = () => !isLockFileHeld(lockOf(folder));
  while (!ends.aborted && !free()) {
    const moved = Promise.withResolvers<void>();
    const watch = NodeFS.watch(folder, () => {
      if (holderOf(folder)?.pid !== holder?.pid) moved.resolve();
    });
    const wait = new AbortController();
    const stop = () => moved.resolve();
    ends.addEventListener("abort", stop, { once: true });
    await Promise.race([
      moved.promise,
      NodeTimersPromises.setTimeout(LOOK_AGAIN_MS, undefined, { signal: wait.signal }).catch(
        () => {},
      ),
    ]);
    wait.abort();
    watch.close();
    ends.removeEventListener("abort", stop);
    // Its card goes first and the lock right after.
    if (!free()) await NodeTimersPromises.setTimeout(200);
  }
}

async function looksAfter(
  input: AloneInput,
  file: PortalFile,
  id: string,
  ends: AbortSignal,
): Promise<boolean> {
  const { folder, version, programs } = input;
  /** Whether another program asked for the folder. */
  const over = Promise.withResolvers<boolean>();
  const closing: Array<() => void> = [() => file.close()];
  try {
    const at = { port: 0 };
    let here: Here | null = readHere(folder);
    const watch = NodeFS.watch(folder, (_, name) => {
      if (name !== "here.json") return;
      here = readHere(folder);
      home.tell();
    });
    closing.push(() => watch.close());
    const surroundings = new Environment(folder, folder === usualFolder() ? "person" : "own");
    const { env } = surroundings;
    const tokens = new SignInTokens(NodePath.join(folder, "sign-in-tokens.json"), (name, text) =>
      surroundings.hold(name, text),
    );
    const agents: ReadonlyArray<Agent> = [
      { instanceId: "claudeAgent", kind: "claude", on: true, env },
      { instanceId: "codex", kind: "codex", on: true, env },
    ];
    /** Refused as signed out since the program last said that somebody is signed in. */
    const refused = new Set<string>();
    const knowing: Knowing = new Knowing({
      agents,
      surroundings,
      folder,
      refused: (one) => refused.has(one),
      looked: (one, signedIn) => {
        if (!signedIn) refused.delete(one);
      },
      limits: () => {},
    });
    const settings = { now: {}, listen: () => {} };
    const machine = await Machine.start({ home: folder, settings, env, fault });
    closing.push(() => machine.close());
    const rooms = new Rooms({ machine, kept: file.sizes });
    const signing = new Signing({
      agents,
      home: folder,
      found: (one) =>
        surroundings
          .found(knowing.agent(one).kind)
          .flatMap(({ name, used }) => (used ? [name] : [])),
      look: knowing.found,
      signedIn: (one) => {
        refused.delete(one);
        knowing.tell();
      },
    });
    closing.push(() => signing.close());
    const awake: Awake = new Awake({
      platform: machine.room.platform,
      // Inside a sealed space the computer around it is held awake from outside.
      wanted: () => here?.space !== "sealed" && home.hosted.length > 0,
      fault,
    });
    closing.push(() => awake.close());
    const sealed = here?.space === "sealed" ? new SealedSpace(() => here!) : null;
    const keys = new Keys(NodePath.join(folder, "key"));
    const own = NodePath.join(folder, "places");
    const home: Home = new Home({
      id,
      ...(here === null ? {} : { around: { name: here.name, platform: here.platform } }),
      home: folder,
      places: [own, ...file.placesWith(own).filter((one) => one !== own)],
      port: input.linkPort ?? LINK_PORT,
      version,
      commit: null,
      env,
      shelf: file,
      machine,
      rooms,
      attachments: new Attachments(NodePath.join(folder, "attachments")),
      keys,
      tools: {
        get url() {
          return `http://127.0.0.1:${at.port}/mcp`;
        },
      },
      agents: knowing.now,
      own: () => [],
      signing,
      tokens,
      lookAt: async (one) => {
        refused.delete(one);
        await knowing.look(knowing.agent(one)).about;
      },
      hours: {
        setup: {
          hours: () => here?.hours ?? null,
          offset: () => here?.offset ?? null,
          keep: (hours) => {
            if (here === null) return false;
            here = { ...here, hours };
            writeHere(folder, here);
            return true;
          },
        },
        read: () => file.hours,
        keep: (now) => (file.hours = now),
      },
      programs,
      program: () => Promise.resolve(programIn(input.files)),
      again: input.again,
      space: sealed,
      listen: (heard) => void knowing.listen(heard),
      met: knowing.met,
      fault,
      jobs: () => [],
      stop: (job) => machine.stop(job),
      history: {
        hour: () => history.hour,
        answer: (from, since) => history.answer(from, since),
      },
      hosts: () => awake.look(),
      answered: (one, signedOut) => {
        if (signedOut) refused.add(one);
        else refused.delete(one);
        knowing.tell();
      },
      ready: (from, only) =>
        ready(
          {
            agents: knowing.now,
            met: knowing.met,
            projects: () => [],
            machine,
            settings: { now: { keepAwakeWhileAgentsWork: true, defaultRuntimeMode: from.may } },
            awake: sealed === null ? awake : { can: () => Promise.resolve(sealed.keptAwake()) },
          },
          from,
          only,
        ),
    });
    const written = new HistoryFile(NodePath.join(folder, "history.sqlite"));
    closing.push(() => written.close());
    const history: History = new History({
      store: written,
      machine,
      me: id,
      homeOf: (chat) => home.homeOf(chat),
      fault,
    });
    closing.push(() => (machine.settle(), history.close()));
    closing.push(() => home.close());
    const runs = new Runs({
      home,
      kept: file,
      folder: NodePath.join(folder, "runs"),
      mayGo: typedByPerson,
      fault,
    });
    closing.push(() => runs.close());
    const commands = new Commands({
      home,
      runs,
      name: "Portal",
      here: () => here,
      sealed,
      stepAside: () => {
        over.resolve(true);
        return gone.promise;
      },
    });
    const gone = Promise.withResolvers<void>();
    const served = await serveHere({ home, machine, keys, commands, env, fault });
    closing.push(() => served.close());
    at.port = served.port;
    knowing.start();
    runs.start();
    await home.start();
    file.answers({
      pid: process.pid,
      kind: "alone",
      name: "Portal",
      address: `http://127.0.0.1:${served.port}`,
      key: NodePath.join(folder, "key"),
    });
    console.log(`[portal] ready on 127.0.0.1:${served.port}`);
    // A new program that nobody speaks with is no better than the one before.
    const trial =
      programs?.tried === true
        ? setTimeout(() => {
            if (!programs.tried) return;
            console.error(
              "[portal] home did not speak with this new Portal; the one before starts again",
            );
            programs.leave();
            input.again();
          }, TRIED_MS)
        : undefined;
    closing.push(() => clearTimeout(trial));
    ends.addEventListener("abort", () => over.resolve(false), { once: true });
    const asked = await over.promise;
    // The answer to whoever takes over goes out only once the folder is free.
    for (const close of closing.splice(0).toReversed()) close();
    gone.resolve();
    return asked;
  } finally {
    for (const close of closing.toReversed()) close();
  }
}
