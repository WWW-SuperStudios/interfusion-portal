/**
 * This computer as the home of others: it sends work there, hears how it goes and takes its commits
 * back. The app gives chats a place with it, and Portal's own command starts an agent with it.
 * A computer that does not answer is away: its work is neither done nor lost.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";

import type { PortalFault, ReadyCheckKind } from "../lib/contracts/portal.ts";

import type { AgentSession, StartInput } from "./agents/agent.ts";
import {
  checksIn,
  copyIn,
  eventIn,
  fileIn,
  freedIn,
  lineIn,
  sameIn,
  stateIn,
  statesIn,
  tipsIn,
} from "./answers.ts";
import type { Attachments } from "./attachments.ts";
import {
  clock,
  Computers,
  type ComputersInput,
  type ProgramThere,
  type Said,
  SPEAKS,
  type There,
} from "./computers.ts";
import type { CopyState } from "./copies.ts";
import { git, originOf, usualBranch } from "./git.ts";
import type { Since } from "./history.ts";
import type { AgentCall, MakeCopy, OpenAgent } from "./hosting.ts";
import { Away, json, lines, type Told } from "./link.ts";
import type { Access, Attached, Copy } from "./model.ts";
import { commitOf, commitsHere, keptAt, pack, through, tips, unpack } from "./moving.ts";
import { packed, type Program } from "./program.ts";
import { placeOf, reading, type RunThere, writing } from "./reaching.ts";
import type { Check } from "./ready.ts";
import { Refused } from "./refused.ts";
import { tooLittle } from "./rooms.ts";
import { ENDED_AT } from "./signInTokens.ts";
import type { StatesAsk } from "./states.ts";
import { unreached } from "./ways.ts";

/** What is asked again and again goes on where it was once the computer is back. */
const TOLD_EVERY = 200;
/** The end of what a command says is what matters. */
const KEPT_WORDS = 64_000;

/** Nobody commits as somebody else by this: it says what it is. */
const KEEP_ALL =
  'git add --all && git -c user.name="Interfusion Portal" -c user.email="portal@localhost" commit --quiet --no-verify --message "What was not committed when the computer was removed"';
const NAMED = { claude: "Claude", codex: "Codex" } as const;

/** A folder of the person with a project in it, under the name other computers know it by. */
export interface ProjectHere {
  readonly id: string;
  readonly folder: string;
}
/** The branch an agent there works on. */
export interface BranchThere {
  readonly place: string;
  readonly chatId: string;
  readonly title: string;
  readonly branch: string;
}

export interface HomeInput extends ComputersInput {
  /** Portal as it runs here, for the computers that get it from this one. */
  readonly program: () => Promise<Program>;
}
/** Why no work goes to a computer while it gets another program. */
export const UPDATING = "it is being updated";
const REMOVING = "it is being removed";
/** How long one that starts again for that may be silent before it is said that it does not come back. */
// It tried the start just before; it goes back by itself within minutes, and nothing tells when it never comes.
const BACK_MS = 8 * 60_000;

/** A copy of a project on another computer, with the branch its work is on. */
export interface CopyThere extends BranchThere {
  readonly folder: string;
  readonly project: ProjectHere;
}

export class Home extends Computers {
  readonly #attachments: Attachments;
  readonly #moving: string;
  readonly #far = new Map<string, FarAgent>();
  /** The last commits on their way to a computer, for each project there. */
  readonly #bringing = new Map<string, Promise<unknown>>();

  readonly #program: HomeInput["program"];
  readonly #fault: HomeInput["fault"];
  /** Who knows of copies on other computers: the work sent by command, and the chats of the app. */
  readonly #copiesOf = new Set<(place: string) => ReadonlyArray<CopyThere>>();
  readonly #leftBy = new Set<(place: string) => void>();
  /** Computers that get their program just now. */
  readonly #updating = new Map<string, Promise<unknown>>();
  /** What was tried on a computer and did not work, so that it is not tried again by itself. */
  readonly #triedOn = new Map<string, string>();
  #mine: Promise<Program> | null = null;
  /** What it is called, once somebody needed it. */
  #mineId: string | null = null;

  constructor(input: HomeInput) {
    super(input);
    this.#program = input.program;
    this.#fault = input.fault;
    this.#attachments = input.attachments;
    this.#moving = NodePath.join(input.places[0], "moving");
  }

  /** What kept a computer from work ended with the program before this one, but not a rest. */
  override async start(): Promise<void> {
    for (const { id, paused, leaving, restsHere } of this.computers) {
      if (paused === null || leaving || restsHere === true) continue;
      if (paused === UPDATING || paused === REMOVING) this.edit(id, { paused: null });
      // A pause from before computers knew hours: it is ended like a rest, and handed on like one.
      else this.edit(id, { restsHere: true });
    }
    await super.start();
  }

  protected override stopsAt(place: string): void {
    for (const far of this.#far.values()) {
      if (far.place !== place) continue;
      far.stop().catch((error: unknown) => this.#fault("Work there did not stop", error));
    }
  }

  protected override chatsAt(id: string): ReadonlyArray<string> {
    return [...this.#far].filter(([, far]) => far.place === id).map(([chat]) => chat);
  }

  protected override forgotten(id: string): void {
    for (const far of this.#far.values()) if (far.place === id) far.lost();
    this.#triedOn.delete(id);
    for (const heard of this.#leftBy) heard(id);
  }

  /** Something went to another computer or came from it. Whoever builds on this may keep it. */
  protected moved(_one: Move, _ok: boolean, _from: number): void {}

  /** Does something with another computer and keeps that it happened, whichever way it went. */
  protected async moves<T>(one: Move, does: () => Promise<T>): Promise<T> {
    const from = Date.now();
    const keep = (ok: boolean) => this.moved(one, ok, from);
    try {
      const answer = await does();
      keep(true);
      return answer;
    } catch (error) {
      keep(false);
      throw error;
    }
  }

  /** Why two computers cannot work together, by what each runs. */
  #apart(said: Said): string | null {
    // One of them runs Portal alone, so what counts is what they say to each other.
    if (said.program !== undefined || this.alone)
      return said.speaks === SPEAKS
        ? null
        : "it has another Portal than this one, and does not understand it";
    return said.version === this.version
      ? null
      : `it has Interfusion ${said.version} and this one ${this.version}`;
  }

  /** This computer's own program, made ready once somebody needs it. */
  #ours(): Promise<Program> {
    this.#mine ??= this.#program().then(
      (program) => {
        this.#mineId = program.id;
        return program;
      },
      (error: unknown) => {
        this.#mine = null;
        throw error;
      },
    );
    return this.#mine;
  }

  /** A computer that gets its program from here follows this one by itself, between two pieces of work. */
  protected override heardFrom(id: string, said: Said): void {
    const { program } = said;
    if (program === undefined || !program.yours || this.#updating.has(id)) return;
    if ((said.host?.working ?? 0) > 0) return;
    this.#follow(id, program).catch((error: unknown) => {
      this.#fault(`Portal on ${this.nameOf(id)} could not be updated`, error);
    });
  }

  async #follow(id: string, there: ProgramThere): Promise<void> {
    const ours = await this.#ours();
    if (there.id === ours.id) {
      if (this.#triedOn.delete(id)) this.tell();
      return void (await this.ask(id, "POST", "/program/keep")).stream.resume();
    }
    if (there.failed === ours.id || this.#triedOn.get(id) === ours.id) return;
    await this.bringProgram(id);
  }

  /** Brings a computer to the program that runs here. It is back with it, or says why not. */
  bringProgram(place: string): Promise<{ readonly from: string; readonly to: string }> {
    const had = this.#updating.get(place) as ReturnType<Home["bringProgram"]> | undefined;
    if (had !== undefined) return had;
    const work = this.#bringProgram(place).finally(() => {
      this.#updating.delete(place);
      this.tell();
    });
    this.#updating.set(place, work);
    this.tell();
    return work;
  }

  async #bringProgram(place: string) {
    const ours = await this.#ours();
    const { computer, said } = this.at(place);
    const { name, paused } = computer;
    if (said?.program === undefined) throw new Refused(`${name} does not answer right now.`);
    const from = said.program.id;
    if (from === ours.id) return { from, to: from };
    this.edit(place, { paused: paused ?? UPDATING });
    try {
      const { stream } = await this.ask(place, "PUT", "/program", packed(ours));
      stream.resume();
      this.#triedOn.set(place, ours.id);
      await this.#backWith(place, name, ours.id, from);
      this.#triedOn.delete(place);
      (await this.ask(place, "POST", "/program/keep")).stream.resume();
      return { from, to: ours.id };
    } finally {
      this.pausedAsBefore(computer);
    }
  }

  /** Until it says that it runs this program, or that it went back to the one before. */
  #backWith(place: string, name: string, to: string, from: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const end = (error?: Error) => {
        clearTimeout(timer);
        quiet();
        if (error === undefined) resolve();
        else reject(error);
      };
      const look = () => {
        const program = this.said.get(place)?.program;
        if (this.links.answers(place) && program?.id === to) end();
        else if (program?.id === from && program.failed === to)
          end(
            new Refused(`The new Portal did not work on ${name}, so it went back to the old one.`),
          );
      };
      const timer = setTimeout(
        () =>
          end(
            new Refused(
              `${name} took the new Portal and started again, but has not answered for ${BACK_MS / 60_000} minutes. Look at it there: \`interfusion-portal log\`.`,
            ),
          ),
        BACK_MS,
      );
      const quiet = this.listen(look);
      look();
    });
  }

  /** Hears of each computer that is no longer one of the person's, after its agents ended here. */
  whenGone(heard: (place: string) => void): void {
    this.#leftBy.add(heard);
  }

  knowsCopies(at: (place: string) => ReadonlyArray<CopyThere>): void {
    this.#copiesOf.add(at);
  }

  /**
   * Removes a computer and leaves nothing of this one there: its work comes home, the sign-ins made
   * from here end, and then the key goes. What is left for the person to do is said. `anyway`: also
   * when some work could not come home, which is lost then.
   */
  async removeWhole(id: string, anyway = false): Promise<ReadonlyArray<string>> {
    const { computer, online, said } = this.at(id);
    const { name, does, whose } = computer;
    if (does === null) return (await this.remove(id), []);
    const agents = said?.host?.agents.map(({ signing }) => signing) ?? [];
    const left: Array<string> = [];
    if (!online) {
      await this.remove(id);
      left.push(
        `${name} did not answer, so what it has of yours is still there. Its key opens nothing here any more. Run this on it to take everything away: interfusion-portal remove`,
      );
      for (const one of agents)
        if (one?.yours === true)
          left.push(
            `Its sign-in to ${NAMED[one.kind]} goes on until you end it: ${ENDED_AT[one.kind]}.`,
          );
      if (agents.length === 0)
        left.push(
          `If you signed in to Claude or Codex there, end it yourself: ${ENDED_AT.claude}, and ${ENDED_AT.codex}.`,
        );
      return left;
    }
    this.edit(id, { paused: REMOVING });
    /** What went wrong ends it, unless the person said to remove it anyway. */
    const tries = async (does: () => Promise<unknown>, not: string, lost: string) => {
      try {
        await does();
      } catch (error) {
        const { message } = error as Error;
        if (!anyway)
          throw new Refused(`${not}, so nothing was removed: ${message}`, { cause: error });
        left.push(`${lost}: ${message}`);
      }
    };
    try {
      for (const copy of [...this.#copiesOf].flatMap((at) => at(id)))
        await tries(
          () => this.#comesHome(copy),
          `The work of "${copy.title}" on ${name} could not come home`,
          `Work of "${copy.title}" on ${name} is lost`,
        );
      for (const one of agents) {
        if (one?.yours !== true) continue;
        const agent = one.kind === "claude" ? "claudeAgent" : "codex";
        const ends = `end it yourself (${ENDED_AT[one.kind]})`;
        await tries(
          () => this.sign(id, { agent, do: "out" }),
          `${NAMED[one.kind]} on ${name} could not be signed out`,
          `${NAMED[one.kind]} is still signed in there, so ${ends}`,
        );
        if (one.token !== null)
          left.push(
            `Its token for ${NAMED[one.kind]} counts until you end it: ${ENDED_AT[one.kind]}.`,
          );
      }
      await this.remove(id, true);
    } catch (error) {
      this.pausedAsBefore(computer);
      throw error;
    }
    if (whose === "other" && left.length === 0) left.push("Nothing of yours is left there.");
    return left;
  }

  /** Stops what works in a copy and brings all of it here, also what was not committed yet. */
  async #comesHome(copy: CopyThere): Promise<void> {
    const { place, folder, project, title, chatId } = copy;
    await this.#far.get(chatId)?.settle();
    const state = await this.copies.look(place, folder);
    if (state === null) return;
    if (state.edited.length + state.added.length > 0) {
      const { exit, said } = await this.run(place, { command: KEEP_ALL, folder, person: true });
      if (exit !== 0) throw new Refused(`"${title}" could not be committed there: ${said.trim()}`);
    }
    await this.bringBranch(copy, project);
  }

  /** Long-lived tokens on helpers that end within two weeks, or have ended: the first one first. */
  get endingTokens(): ReadonlyArray<{
    readonly place: string;
    readonly instanceId: string;
    readonly kind: "claude" | "codex";
    readonly endsAt: string;
  }> {
    return this.all
      .flatMap(({ computer, said }) =>
        (said?.host?.agents ?? []).flatMap(({ instanceId, signing }) =>
          signing?.token?.ending === true
            ? [
                {
                  place: computer.id,
                  instanceId,
                  kind: signing.kind,
                  endsAt: signing.token.endsAt,
                },
              ]
            : [],
        ),
      )
      .toSorted((a, b) => a.endsAt.localeCompare(b.endsAt));
  }

  /** What a computer runs, and whether an update from here would change that. */
  versionOf({ said }: There): { readonly runs: string; readonly update: boolean } | null {
    if (said === null) return null;
    const { program, version } = said;
    const update = program?.yours === true && this.#mineId !== null && program.id !== this.#mineId;
    return { runs: version, update };
  }

  /** What is wrong with a computer besides its agents, and the one next step. Null when nothing is. */
  faultOf(there: There): PortalFault | null {
    const { computer, online, said } = there;
    const { id, name } = computer;
    if (this.rests(there) !== undefined) return null;
    if (!online) {
      const failed = this.links.failed(id);
      return failed.length === 0 ? null : unreached(name, failed);
    }
    if (said === null) return null;
    const { program, host } = said;
    if (program !== undefined && program.failed !== null && program.failed === this.#mineId)
      return {
        words: "The newest Portal did not work there, so it runs the one before.",
        next: "Look why in its log there, then update it again.",
        run: "interfusion-portal log",
      };
    if (host !== null && this.#apart(said) !== null && !this.#updating.has(id))
      return {
        words: `It runs another version than ${this.me.name}, so no work goes there.`,
        next: `Update it on ${name}.`,
        ...(program === undefined ? {} : { run: "interfusion-portal update" }),
      };
    return host?.unwatched === true
      ? {
          words:
            "Nothing on that computer looks after its space, so it is not started or stopped by its hours.",
          next: `Run the setup again on ${name}. It goes on where it was.`,
          run: "interfusion-portal setup",
        }
      : null;
  }

  /** Why no new work goes there now, or null when it can. */
  notNow(there: There, instanceId: string): string | null {
    const { computer, online, said } = there;
    if (computer.does === null) return "it only gives work to this one";
    if (computer.paused !== null) return `it is paused: ${computer.paused}`;
    const rests = this.rests(there);
    if (rests !== undefined) return `it rests until ${clock(rests)}`;
    if (!online) return "it does not answer";
    if (said?.host == null) return "it has not said yet what it can do";
    const no = this.#apart(said);
    if (no !== null) return no;
    const agent = said.host.agents.find((one) => one.instanceId === instanceId);
    return agent === undefined ? `it has no ${instanceId}` : agent.ready ? null : agent.why;
  }

  /** Why one more agent does not fit on that computer now, where so many of ours will end. */
  noRoom(place: string, instanceId: string, sent: number, ending: number): string | null {
    const host = this.said.get(place)?.host;
    const size = host?.agents.find((one) => one.instanceId === instanceId)?.mb;
    if (host == null || size == null) return null;
    // What was sent there a moment ago is not in what that computer last said.
    const coming = Math.max(0, sent - host.working);
    return tooLittle(host.freeMb - coming * size, size, ending);
  }

  /** Whether another computer is ready for work from here. It looks when it is asked. */
  async readyThere(place: string, check?: ReadyCheckKind): Promise<ReadonlyArray<Check>> {
    const { stream } = await this.ask(place, "POST", "/ready", JSON.stringify({ check }));
    return checksIn(this.nameOf(place), await json(stream));
  }

  /** What another computer did since then, by its own count. */
  async historyThere(place: string, since: Since): Promise<unknown> {
    const told = await this.ask(place, "POST", "/history", JSON.stringify(since)).catch(
      (error: unknown) => {
        if (error instanceof Refused && error.message.includes("does not know /history"))
          throw new Refused("It has an older version, which keeps no history. Update it there.");
        throw error;
      },
    );
    return json(told.stream);
  }

  /** Stops what runs on another computer and is none of our chats. */
  async stopThere(place: string, job: string): Promise<void> {
    (await this.ask(place, "POST", "/job/stop", JSON.stringify({ job }))).stream.resume();
  }

  // Work there.

  /** Where attached files are on the computer a chat runs on. */
  filesOf(place: string | null): string {
    if (place === null) return this.#attachments.folder;
    const files = this.said.get(place)?.host?.files;
    if (files === undefined) throw new Refused(`${this.nameOf(place)} does not answer right now.`);
    return files;
  }

  async bringFiles(place: string, files: ReadonlyArray<Attached>): Promise<void> {
    for (const { id, name } of files) {
      const file = this.#attachments.find(id);
      if (file === null) throw new Refused(`${name} is no longer here.`);
      const bytes = await NodeFS.promises.readFile(file);
      await this.again(place, "PUT", `/file?id=${encodeURIComponent(id)}`, bytes);
    }
  }

  /** Brings a project's commits there and makes the chat a copy of its own. `says` what it does. */
  async copy(
    place: string,
    chatId: string,
    project: ProjectHere,
    copy: Copy,
    about: string,
    again: string | null,
    says: (doing: string) => void,
  ): Promise<{ readonly folder: string; readonly branch: string }> {
    const { folder } = project;
    const same = this.only(place);
    // What comes home would write over it.
    if (copy.branch !== null && again === null && (await hasBranch(folder, copy.branch)))
      throw new Refused(
        `There is a branch ${copy.branch} here already. Work on ${this.nameOf(place)} needs a name of its own.`,
      );
    const commit = await commitOf(folder, copy.from);
    const remote = await originOf(folder);
    says(`Bringing the project to ${this.nameOf(place)}`);
    // One after the other, so the second sends only what did not come with the first.
    const key = `${place}|${project.id}`;
    const before = this.#bringing.get(key);
    const mine = (async () => {
      // However that one ended, it told whoever asked for it.
      if (before !== undefined) await Promise.allSettled([before]);
      // It asks first what is there, so a line that broke after the last byte sends nothing twice.
      await this.still(place, () =>
        this.#bringThere(place, chatId, project, about, commit, remote, same),
      );
    })();
    this.#bringing.set(key, mine);
    await mine.finally(() => {
      if (this.#bringing.get(key) === mine) this.#bringing.delete(key);
    });
    same();
    says(`Making its copy on ${this.nameOf(place)}`);
    const asks: MakeCopy = {
      project: project.id,
      title: NodePath.basename(folder),
      chat: chatId,
      commit,
      branch: copy.branch,
      about,
      again,
      remote,
    };
    const { stream } = await this.ask(place, "POST", "/copy", JSON.stringify(asks));
    return this.#ownCopy(place, folder, asks, copyIn(this.nameOf(place), await json(stream)));
  }

  /**
   * The commits of its branch come home under the same name, so a computer may name only the one
   * that was asked for, or a new one that no work here has.
   */
  async #ownCopy(
    place: string,
    project: string,
    { branch: asked, again }: MakeCopy,
    made: { readonly folder: string; readonly branch: string },
  ) {
    const { folder, branch } = made;
    const wrong = () =>
      new Refused(
        `${this.nameOf(place)} answered with another copy than it was asked for (${branch}), so no work goes there. Look at that computer before you use it again.`,
      );
    if (again !== null && folder !== again) throw wrong();
    if (asked !== null) {
      if (branch !== asked) throw wrong();
    } else if (!NEW_BRANCH.test(branch) || (await hasBranch(project, branch))) throw wrong();
    return { folder, branch };
  }

  async #bringThere(
    place: string,
    chatId: string,
    { id, folder }: ProjectHere,
    title: string,
    commit: string,
    remote: string | null,
    same: () => void,
  ): Promise<void> {
    const at = `project=${encodeURIComponent(id)}&title=${encodeURIComponent(NodePath.basename(folder))}`;
    const { stream } = await this.ask(
      place,
      "GET",
      `/git?${at}&commit=${commit}&remote=${encodeURIComponent(remote ?? "")}`,
    );
    const there = tipsIn(this.nameOf(place), await json(stream));
    const ref = keptAt(chatId);
    await git(folder, ["update-ref", ref, commit]);
    if (there.has) return;
    await this.moves({ place, way: "out", what: "git", title, chatId }, () =>
      through(this.#moving, async (file) => {
        await pack(folder, ref, there.tips, file);
        same();
        const bytes = NodeFS.createReadStream(file);
        const to = `/git?${at}&chat=${encodeURIComponent(chatId)}`;
        (await this.ask(place, "PUT", to, bytes)).stream.resume();
      }),
    );
  }

  /** What is in a copy there, and takes it away if it still is as it was seen. */
  readonly copies = {
    look: async (place: string, folder: string): Promise<CopyState | null> => {
      const told = await this.ask(place, "POST", "/copy/look", JSON.stringify({ folder }));
      return stateIn(this.nameOf(place), await json(told.stream)).state;
    },
    drop: async (place: string, folder: string, seen: CopyState): Promise<number | null> => {
      const told = await this.ask(place, "POST", "/copy/drop", JSON.stringify({ folder, seen }));
      return freedIn(this.nameOf(place), await json(told.stream)).freed;
    },
  };

  /** How the files of a folder there stood. */
  async states(place: string, ask: StatesAsk): Promise<unknown> {
    const told = await this.ask(place, "POST", "/states", JSON.stringify(ask));
    return statesIn(ask.what, this.nameOf(place), await json(told.stream));
  }

  // A command and files there.

  async run(
    place: string,
    one: RunThere,
    gone?: AbortSignal,
  ): Promise<{ readonly exit: number | null; readonly said: string }> {
    const move = { place, way: "out", what: "job", title: one.command } as const;
    return this.moves(move, () => this.#run(place, one, gone));
  }

  async #run(place: string, one: RunThere, gone?: AbortSignal) {
    const { stream } = await this.ask(place, "POST", "/run", JSON.stringify(one));
    const stop = () => stream.close();
    gone?.addEventListener("abort", stop, { once: true });
    let said = "";
    for await (const one of lines(stream)) {
      const line = lineIn(this.nameOf(place), one);
      if (line.said === undefined) return { exit: line.exit ?? null, said };
      said = (said + line.said).slice(-KEPT_WORDS);
    }
    throw new Refused(
      `${this.nameOf(place)} stopped answering before the command ended, so it was stopped there.`,
    );
  }

  async sendFile(
    place: string,
    file: string,
    to: string,
    replace: boolean,
    gone?: AbortSignal,
  ): Promise<{ readonly path: string; readonly bytes: number }> {
    const at = `path=${encodeURIComponent(to)}&replace=${replace ? "yes" : "no"}`;
    return this.moves({ place, way: "out", what: "file", title: to }, async () => {
      const bytes = await reading(placeOf(file));
      return whileThere(gone, bytes, async () => {
        const { stream } = await this.ask(place, "PUT", `/path?${at}`, bytes);
        return fileIn(this.nameOf(place), await json(stream));
      });
    });
  }

  async getFile(
    place: string,
    path: string,
    to: string,
    replace: boolean,
    gone?: AbortSignal,
  ): Promise<number> {
    const at = `path=${encodeURIComponent(path)}`;
    return this.moves({ place, way: "back", what: "file", title: path }, async () => {
      const { stream } = await this.ask(place, "GET", `/path?${at}`);
      return whileThere(gone, stream, () => writing(placeOf(to), stream, replace));
    });
  }

  setUp(
    place: string,
    one: {
      readonly command: string;
      readonly folder: string;
      readonly said: (words: string) => void;
    },
  ) {
    let stop = () => {};
    const ended = (async () => {
      const { command, folder } = one;
      const { stream } = await this.ask(
        place,
        "POST",
        "/setup",
        JSON.stringify({ command, folder }),
      );
      stop = () => stream.close();
      for await (const each of lines(stream)) {
        const line = lineIn(this.nameOf(place), each);
        if (line.said !== undefined) one.said(line.said);
        else return line.exit ?? null;
      }
      return null;
    })();
    return { ended, stop: () => stop() };
  }

  /** Brings the commits of a chat's branch home, under the same name. */
  async bringBranch(one: BranchThere, { id, folder }: ProjectHere): Promise<void> {
    const { place, title, chatId, branch } = one;
    const at = `project=${encodeURIComponent(id)}&branch=${encodeURIComponent(branch)}`;
    const had = await this.#knownThere(folder, chatId, branch);
    const { stream, type } = await this.again(
      place,
      "POST",
      `/git/branch?${at}`,
      JSON.stringify(had),
    );
    if (type === "application/json") {
      // Nothing was committed since the last time.
      const { same } = sameIn(this.nameOf(place), await json(stream));
      if (!(await leadsTo(folder, had, same)))
        throw new Refused(
          `${this.nameOf(place)} put this branch on a commit that it never had from here (${same.slice(0, 9)}).`,
        );
      await git(folder, ["update-ref", `refs/heads/${branch}`, same]);
      return;
    }
    const coming = { place, way: "back", what: "git", title, chatId } as const;
    await this.moves(coming, () =>
      through(this.#moving, (file) =>
        unpack(folder, stream, file, `+refs/heads/${branch}:refs/heads/${branch}`),
      ),
    );
  }

  /**
   * The commits here that a computer may know of: what this chat began from, what came home of it,
   * and the branch everybody starts from. No other: a name of one is enough to ask for it later.
   */
  async #knownThere(
    folder: string,
    chatId: string,
    branch: string,
  ): Promise<ReadonlyArray<string>> {
    const usual = await usualBranch(folder);
    return tips(folder, [
      keptAt(chatId),
      `refs/heads/${branch}`,
      ...(usual === null ? [] : [`refs/remotes/${usual}`]),
    ]);
  }

  /**
   * The agent of a chat that runs on another computer. With `after`, it goes on hearing one that
   * runs there already, from the first thing that is not on disk here. `bring` takes its commits home.
   */
  agentAt(
    { id, title, place }: { readonly id: string; readonly title: string; readonly place: string },
    input: FarStart,
    after: number | null,
    bring: () => Promise<void>,
  ): AgentSession {
    const same = this.only(place);
    const far = new FarAgent({
      ...input,
      title,
      place,
      chat: id,
      after,
      name: () => this.nameOf(place),
      call: async (method, path, body) => {
        same();
        return this.again(place, method, path, body);
      },
      once: async (method, path, body) => {
        same();
        return this.ask(place, method, path, body);
      },
      back: () => this.links.back(place),
      bring,
      over: () => {
        if (this.#far.get(id) === far) this.#far.delete(id);
      },
    });
    this.#far.set(id, far);
    return far;
  }
}

export interface Move {
  readonly place: string;
  readonly way: "out" | "back";
  readonly what: "job" | "file" | "git";
  readonly title: string;
  readonly chatId?: string;
  readonly why?: string;
}

export type FarStart = Omit<OpenAgent, "chat" | "title"> & Pick<StartInput, "heard">;

interface FarInput extends FarStart {
  readonly place: string;
  readonly chat: string;
  readonly title: string;
  readonly after: number | null;
  readonly name: () => string;
  readonly call: (method: string, path: string, body?: string) => Promise<Told>;
  readonly once: (method: string, path: string, body?: string) => Promise<Told>;
  readonly back: () => Promise<void>;
  readonly bring: () => Promise<void>;
  readonly over: () => void;
}

/** One agent on another computer. What is asked of it waits while that computer is away. */
class FarAgent implements AgentSession {
  readonly place: string;
  readonly pid = undefined;
  readonly #input: FarInput;
  readonly #ready: Promise<unknown>;
  #last: number;
  #closed = false;
  /** Resolves once the turn that goes on is over, or the agent is gone. */
  #turn: PromiseWithResolvers<void> | null = null;

  constructor(input: FarInput) {
    this.#input = input;
    this.place = input.place;
    this.#last = input.after ?? 0;
    const { chat, title, folder, maker, access, native, at, guide, given } = input;
    const open: OpenAgent = { chat, title, folder, maker, access, native, at, guide, given };
    this.#ready =
      input.after === null
        ? input.call("POST", "/agent/open", JSON.stringify(open))
        : Promise.resolve();
    // One that is picked up again is heard because its turn goes on.
    if (input.after !== null) this.#turn = Promise.withResolvers<void>();
    // Whoever sends to it is told; one that is never sent anything has nothing to say either.
    this.#ready.then(
      () => this.#listen(),
      () => {},
    );
  }

  fits(maker: StartInput["maker"], access: Access): boolean {
    const { maker: own, access: may } = this.#input;
    return access === may && JSON.stringify(maker) === JSON.stringify(own);
  }

  async send(send: Parameters<AgentSession["send"]>[0]): Promise<void> {
    await this.#ready;
    this.#turn ??= Promise.withResolvers<void>();
    await this.#do({ id: send.id, do: "send", send });
  }

  async stop(): Promise<void> {
    await this.#do({ id: NodeCrypto.randomUUID(), do: "stop" });
  }

  /** Stops the turn that goes on, and waits until it is over and its commits are here. */
  async settle(): Promise<void> {
    if (this.#turn === null) return;
    await this.stop();
    await this.#turn?.promise;
  }

  answer(key: string, answer: Parameters<AgentSession["answer"]>[1]): void {
    this.#do({ id: `answer:${key}`, do: "answer", key, answer }).catch((error: unknown) =>
      this.#gone((error as Error).message),
    );
  }

  /** The core ends one as soon as it is quiet: it is picked up again in a second. */
  idle(): Promise<boolean> {
    return Promise.resolve(true);
  }

  close(): void {
    if (this.#closed) return;
    this.leave();
    // One that is away ends it when it is back and hears which chats still count.
    this.#input
      .once("POST", "/agent", JSON.stringify({ chat: this.#input.chat, id: "close", do: "close" }))
      .then(
        ({ stream }) => stream.resume(),
        () => {},
      );
  }

  leave(): void {
    this.#closed = true;
    this.#turn?.resolve();
    this.#input.over();
  }

  lost(): void {
    this.#gone("The computer it worked on was removed.");
  }

  #gone(words: string): void {
    if (this.#closed) return;
    this.leave();
    this.#input.heard({ type: "exit", words });
  }

  async #do(call: Record<string, unknown> & Pick<AgentCall, "do" | "id">): Promise<void> {
    const { stream } = await this.#input.call(
      "POST",
      "/agent",
      JSON.stringify({ chat: this.#input.chat, ...call }),
    );
    stream.resume();
  }

  async #listen(): Promise<void> {
    const chat = encodeURIComponent(this.#input.chat);
    let had = this.#last;
    while (!this.#closed) {
      try {
        const { status, stream } = await this.#input.call(
          "GET",
          `/agent/events?chat=${chat}&after=${this.#last}`,
        );
        if (status === 410) {
          this.leave();
          return this.#input.heard({ type: "cut-off" });
        }
        for await (const one of lines(stream)) {
          const { n, event } = eventIn(this.#input.name(), one);
          if (event.type === "ended") await this.#home();
          if (this.#closed) return void stream.close();
          this.#last = n;
          this.#input.heard(event, n);
          if (event.type === "ended" || event.type === "exit") {
            this.#turn?.resolve();
            this.#turn = null;
          }
          // Only text still being written is not on disk yet.
          if (event.type === "more" || (event.type !== "ended" && n - had < TOLD_EVERY)) continue;
          had = n;
          await this.#do({ id: `have:${n}`, do: "have", n });
        }
      } catch (error) {
        if (error instanceof Refused && !(error instanceof Away)) return this.#gone(error.message);
      }
      // The line broke. It goes on from the last thing that arrived.
      if (this.#closed) return;
      await NodeTimersPromises.setTimeout(100);
      await this.#input.back();
    }
  }

  /** Its commits come home before its answer counts as given, so whoever hears it can see them. */
  async #home(): Promise<void> {
    await this.#input.bring().catch((error: unknown) =>
      this.#input.heard({
        type: "item",
        key: `bring-${this.#last}`,
        under: null,
        state: "done",
        body: {
          kind: "notice",
          level: "warning",
          text: `Its commits are still on the other computer: ${(error as Error).message}`,
        },
      }),
    );
  }
}

/** How a computer names the branch of a new copy (`copies.ts`). */
const NEW_BRANCH = /^interfusion\/[a-z0-9][a-z0-9-]{0,80}$/;
const hasBranch = async (folder: string, branch: string): Promise<boolean> =>
  (await git(folder, ["for-each-ref", "--count=1", "--format=x", `refs/heads/${branch}`])) !== "";
/** Whether one of these commits is this one or came after it. */
async function leadsTo(
  folder: string,
  tips: ReadonlyArray<string>,
  commit: string,
): Promise<boolean> {
  if ((await commitsHere(folder, [commit])).length === 0) return false;
  const input = [commit, ...tips.map((one) => `^${one}`), ""].join("\n");
  return (await git(folder, ["rev-list", "--max-count=1", "--stdin"], { input })) === "";
}

/** Ends the way of a file when whoever asked for it stops, so nothing goes on for nobody. */
async function whileThere<A>(
  gone: AbortSignal | undefined,
  bytes: NodeStream.Readable,
  work: () => Promise<A>,
): Promise<A> {
  const stop = () => void bytes.destroy(new Refused("It was stopped before the file was over."));
  if (gone?.aborted) stop();
  gone?.addEventListener("abort", stop, { once: true });
  try {
    return await work();
  } finally {
    gone?.removeEventListener("abort", stop);
  }
}
