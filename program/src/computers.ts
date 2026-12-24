/**
 * This computer among the person's others, whichever side it is on: the line to each, how one is
 * added, what each last said about itself, and what it does here for the others. What somebody does
 * with them (the app, or Portal's own command) is built on top.
 */
import * as NodeOS from "node:os";
import * as NodeTimersPromises from "node:timers/promises";

import type { PortalSetup, PortalSpace, PortalTimes, PortalWay, ReadyCheckKind } from "../lib/contracts/portal.ts";

import { aboutIn, refusedIn, signingIn, spaceIn, timesIn } from "./answers.ts";
import type { Attachments } from "./attachments.ts";
import { found, lookFor, type Near } from "./finding.ts";
import { commitsAs, whoCommits } from "./git.ts";
import { Hosting } from "./hosting.ts";
import { Hours, hoursOf, type KeptHours } from "./hours.ts";
import {
  type Coming,
  Invitations,
  Invited,
  LASTS_MS,
  readWords,
  type Welcome,
} from "./invitations.ts";
import { allSteps } from "./knocking.ts";
import { type Hello, Joiner, Joining } from "./joining.ts";
import type { Piece, Since } from "./history.ts";
import type { Keys } from "./keys.ts";
import {
  answerJson,
  type Asked,
  Away,
  json,
  jsonOrNothing,
  LINK_PORT,
  lines,
  Links,
  type Told,
  whole,
} from "./link.ts";
import type { Machine } from "./machine.ts";
import type { Access, AgentKind, Computer, Gives, Invitation } from "./model.ts";
import type { Programs } from "./program.ts";
import { named } from "./named.ts";
import { reached } from "./reaching.ts";
import { type Check, type KnownAgent, notReady } from "./ready.ts";
import { Refused } from "./refused.ts";
import type { Rooms } from "./rooms.ts";
import type { Install, SignIn, Signing } from "./signing.ts";
import type { SignInTokens, TokenAbout } from "./signInTokens.ts";
import { parts, wayOf } from "./ways.ts";

/**
 * What two computers have to have in common to work together, when one runs Portal alone. It grows
 * when an older one could no longer do what a newer one asks. Two with Interfusion compare versions.
 */
export const SPEAKS = 1;
/** Something that runs on a computer, as another one hears of it. */
export interface JobThere {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly since: string;
  readonly waiting: boolean;
}
/** Whether an agent can work on a computer, as its own program says. */
export interface AgentThere {
  readonly instanceId: string;
  readonly ready: boolean;
  readonly why: string | null;
  /** What one takes there, in MB, once one was measured. */
  readonly mb: number | null;
  /** The model it takes when nobody names one. */
  readonly model?: string | null;
  /** Left out by a computer that knows no sign-in from home. */
  readonly signing?: SigningThere;
}
/** How an AI is signed in there, how a sign-in that has begun goes, and its install. */
export interface SigningThere {
  readonly kind: AgentKind;
  readonly version: string | null;
  readonly signIn: SignIn;
  readonly install: Install;
  readonly token: TokenAbout | null;
  /** Whether it was made from the computer this is said to, which may end it. */
  readonly yours: boolean;
}
export interface ProgramThere {
  readonly id: string;
  /** One that was tried there and left again, because it did not work. */
  readonly failed: string | null;
  /** Whether it takes its program from the computer it says this to. */
  readonly yours: boolean;
}
/** What a computer says about itself, again whenever it changes. */
export interface Said {
  readonly hello: Hello;
  readonly version: string;
  /** What it runs, when it runs from a checkout of the source. */
  readonly commit: string | null;
  /** Only for one that runs Portal alone, which gets its program from home. */
  readonly program?: ProgramThere;
  /** Which words it speaks on the line. Left out by one from before that was said. */
  readonly speaks?: number;
  readonly addresses: ReadonlyArray<string>;
  /** Only for one whose work may run here. */
  readonly host: {
    readonly files: string;
    readonly agents: ReadonlyArray<AgentThere>;
    readonly working: number;
    readonly load: number;
    readonly cores: number;
    readonly freeMb: number;
    readonly totalMb: number;
    readonly diskFreeMb: number;
    /** How busy it was in the last hour, a reading a minute. */
    readonly busy: ReadonlyArray<number>;
    /** What runs there that did not come from here. */
    readonly jobs: ReadonlyArray<JobThere>;
    /** Left out by an older one, which always takes work. */
    readonly times?: PortalTimes;
    readonly space?: PortalSpace;
    /** Its space is sealed, and what should start and stop it was not heard for a while. */
    readonly unwatched?: boolean;
  } | null;
}
export interface There {
  readonly computer: Computer;
  readonly online: boolean;
  /** Its last words, which may be old when it is away. */
  readonly said: Said | null;
}

/** Where the computers and invitations are written down. */
export interface Shelf {
  readonly computers: () => ReadonlyArray<Computer>;
  readonly invitations: () => ReadonlyArray<Invitation>;
  readonly keep: (one: Computer | Invitation) => void;
  readonly forget: (id: string) => void;
}
/** How much of this computer the agents have, when that can be changed. */
export interface SpaceHere {
  readonly now: () => PortalSpace;
  /** Whether nothing outside looks after it any more. */
  readonly unwatched: () => boolean;
  /** The person removed this computer at home, so the space made for it goes. */
  readonly end: () => void;
  /** Asks for another size, up to what somebody allowed here. */
  readonly set: (wanted: Partial<Size>) => PortalSpace;
}
export interface Size {
  readonly cpus: number;
  readonly memoryMb: number;
  readonly diskMb: number;
}

const now = () => new Date().toISOString();
/** What commands read as this computer or as all of them, so that no computer is called so. */
const WORDS_FOR_COMPUTERS = ["here", "all"];
const NAMED: Record<AgentKind, string> = { claude: "Claude", codex: "Codex" };
/** A space that is started again needs this long until it answers. Later than that it is away. */
// Nothing says that a computer which should be back is not.
const LATE_MS = 15 * 60_000;

/** What one that joined has of its home, and how it got it. */
export interface Joined extends Welcome {
  readonly came: string;
  /** Where home answered. */
  readonly address: string;
}
// A line is tried again after 30 seconds at most, so every way had its turn by then.
const REACHES_MS = 45_000;

/** What another computer says about when this one works. */
export interface HoursAsked {
  readonly hours?: string;
  readonly rest?: {
    readonly until: "hours" | "started";
    readonly running?: "finish" | "stop" | undefined;
    readonly why?: string | undefined;
  };
  readonly begin?: true;
}
/** What another computer asks to have done with a sign-in here. */
export type SigningAsked = { readonly agent: string } & (
  | { readonly do: "start"; readonly way?: string | undefined }
  | { readonly do: "give"; readonly id: string; readonly text: string }
  | { readonly do: "cancel"; readonly id: string }
  | { readonly do: "out" }
  | { readonly do: "token"; readonly text: string; readonly endsAt: string | null }
  | { readonly do: "install" }
  | { readonly do: "cancel-install"; readonly id: string }
);

export interface ComputersInput {
  readonly id: string;
  /** The computer around a sealed space, whose name and system a person knows. */
  readonly around?: { readonly name: string; readonly platform: string };
  readonly home: string;
  /** Where copies of other computers' projects are, this program's own folder first. */
  readonly places: readonly [string, ...ReadonlyArray<string>];
  readonly port: number;
  readonly version: string;
  readonly commit: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly shelf: Shelf;
  readonly machine: Machine;
  readonly rooms: Rooms;
  readonly attachments: Attachments;
  readonly keys: Keys;
  readonly tools: { readonly url: string };
  readonly agents: () => ReadonlyArray<KnownAgent>;
  /** The folders of this computer's own projects. */
  readonly own: () => ReadonlyArray<string>;
  readonly signing: Signing;
  readonly tokens: SignInTokens;
  /** Asks an AI here again, after something about its sign-in changed. */
  readonly lookAt: (instanceId: string) => Promise<void>;
  /** The hours that were asked for, and those that the setup on this computer wrote down. */
  readonly hours: {
    readonly setup: {
      readonly hours: () => string | null;
      readonly keep: (hours: string | null) => boolean;
      /** How far the clock that counts is ahead of UTC, in minutes. Null for this computer's own. */
      readonly offset: () => number | null;
    };
    readonly read: () => KeptHours;
    readonly keep: (now: KeptHours) => void;
  };
  /** The program of its own that home may replace. Null for Interfusion, which updates itself. */
  readonly programs: Programs | null;
  /** Starts this program again on what is on disk. */
  readonly again: () => void;
  /** Null when the agents have the whole computer. */
  readonly space: SpaceHere | null;
  /** Hears when what an agent says about itself changed. */
  readonly listen: (heard: () => void) => void;
  /** Until every agent here said what it can do. */
  readonly met: () => Promise<void>;
  readonly fault: (words: string, cause: unknown) => void;
  /** What runs here beside the work of other computers, and how to stop one of them. */
  readonly jobs: () => ReadonlyArray<JobThere>;
  readonly stop: (job: string) => void;
  /** Hears when work of another computer begins or ends here. */
  readonly hosts: () => void;
  /** Hears when an agent answered here for another computer, or was refused as signed out. */
  readonly answered: (instanceId: string, signedOut: boolean) => void;
  /** What this computer did: its last hour in percent, and what another one lacks of it. */
  readonly history: {
    readonly hour: () => ReadonlyArray<number>;
    readonly answer: (home: string, since: Since) => Piece;
  };
  /** Whether this computer is ready for work of that one. */
  readonly ready: (
    from: { name: string; may: Access },
    only?: ReadyCheckKind,
  ) => Promise<ReadonlyArray<Check>>;
}

export class Computers {
  readonly me: Hello;
  readonly version: string;
  protected readonly links: Links;
  protected readonly said = new Map<string, Said>();
  readonly #input: ComputersInput;
  readonly #joining: Joining;
  readonly #invitations: Invitations;
  readonly #hosting: Hosting;
  readonly #hours: Hours;
  readonly #listeners = new Set<() => void>();
  readonly #tellers = new Set<() => void>();
  readonly #followed = new Set<string>();
  /** Computers that are told just now of a rest that was kept here. */
  readonly #handing = new Set<string>();
  /** The computer from where a sign-in that goes on here was begun. */
  readonly #signingFrom = new Map<AgentKind, string>();
  readonly #up = Promise.withResolvers<void>();
  #finder: { readonly close: () => void } | null = null;
  #joiner: Joiner | null = null;
  #closed = false;

  constructor(input: ComputersInput) {
    this.#input = input;
    this.version = input.version;
    this.me = {
      id: input.id,
      name: input.around?.name ?? NodeOS.hostname().replace(/\.local$/, ""),
      platform: input.around?.platform ?? input.machine.room.platform,
      port: input.port,
    };
    this.#hosting = new Hosting({
      roots: input.places,
      agents: () => input.agents().map(({ agent }) => agent),
      own: input.own,
      attachments: input.attachments,
      machine: input.machine,
      rooms: input.rooms,
      keys: input.keys,
      tools: input.tools,
      changed: () => {
        input.hosts();
        this.news();
      },
      answered: input.answered,
      closed: () => this.#hours.closed,
    });
    this.#hours = new Hours({
      ...input.hours,
      name: this.me.name,
      changed: () => this.tell(),
    });
    this.#joining = new Joining({
      me: () => this.me,
      knows: this.#knows,
      changed: () => this.tell(),
    });
    this.#invitations = new Invitations({
      kept: {
        all: input.shelf.invitations,
        keep: input.shelf.keep,
        forget: input.shelf.forget,
      },
      me: () => this.me,
      known: (id) => {
        const one = this.computers.find((each) => each.id === id);
        return one === undefined
          ? null
          : { name: one.name, answers: this.links.answers(id), came: one.came ?? null };
      },
      add: (coming, key, by, address) => this.#invitedIn(coming, key, by, address),
      changed: () => this.tell(),
    });
    this.links = new Links({
      id: this.me.id,
      port: input.port,
      peers: () => this.computers,
      answer: (peer, asked) => {
        this.#answer(peer.id, asked).catch((error: unknown) => {
          if (error instanceof Refused) return answerJson(asked, { refused: error.message }, 409);
          input.fault(`${peer.name} asked something that did not work`, error);
          answerJson(asked, { refused: `It broke there: ${(error as Error).message}` }, 500);
        });
      },
      stranger: (asked, address) => {
        this.#joining.answer(asked, address).catch((error: unknown) => {
          if (error instanceof Refused) return answerJson(asked, { refused: error.message }, 409);
          input.fault("A computer that wanted to join could not", error);
          answerJson(asked, { refused: "That did not work. Ask to join again." }, 500);
        });
      },
      invitation: (id) => this.#invitations.line(id),
      invites: () => this.#invitations.open,
      invited: (id, asked, line) => {
        this.#invitations.answer(id, asked, line).catch((error: unknown) => {
          if (error instanceof Refused) return answerJson(asked, { refused: error.message }, 409);
          input.fault("A computer that was invited could not join", error);
          answerJson(asked, { refused: "That did not work at home. Run the line again." }, 500);
        });
      },
      fault: input.fault,
      changed: (id) => {
        void this.#follow(id);
        this.tell();
      },
    });
    input.machine.listen(() => this.news());
    input.listen(() => this.news());
    input.signing.listen(() => {
      this.#attribute();
      this.news();
    });
  }

  /** What else a computer may ask here, for whoever builds on this. Answers whether it was one. */
  protected asksHere(_computer: Computer, _asked: Asked): Promise<boolean> {
    return Promise.resolve(false);
  }
  /** A computer is no longer one of the person's. */
  protected forgotten(_id: string): void {}
  /** What a computer just said about itself. */
  protected heardFrom(_id: string, _said: Said): void {}
  /** The chats that run on that computer for this one. */
  protected chatsAt(_id: string): ReadonlyArray<string> {
    return [];
  }

  /** Begins to reach the others. Only once the chats that run there are picked up again. */
  async start(): Promise<void> {
    this.#hours.start();
    await this.links.follow(false).finally(this.#up.resolve);
  }

  /** Until every computer that is there said what it can do. Matters only right after a start. */
  async met(): Promise<void> {
    await this.#up.promise;
    await Promise.all(
      this.computers.map(async ({ id }) => {
        await this.links.tried(id);
        while (this.links.answers(id) && !this.said.has(id) && !this.#closed)
          await new Promise<void>((resolve) => {
            const over = this.listen(() => (over(), resolve()));
          });
      }),
    );
  }

  close(): void {
    this.#closed = true;
    this.#hours.close();
    this.#joiner?.close();
    this.#joining.close();
    this.links.close();
    this.#hosting.close();
  }
  /** Whether this is Portal without Interfusion. */
  protected get alone(): boolean {
    return this.#input.programs !== null;
  }
  protected get closed(): boolean {
    return this.#closed;
  }

  listen(heard: () => void): () => void {
    this.#listeners.add(heard);
    return () => void this.#listeners.delete(heard);
  }

  // The computers.

  get computers(): ReadonlyArray<Computer> {
    return this.#input.shelf.computers();
  }

  get all(): ReadonlyArray<There> {
    return this.computers.map((computer) => ({
      computer,
      online: this.links.answers(computer.id),
      said: this.said.get(computer.id) ?? null,
    }));
  }

  find(name: string): There {
    const id = named(this.computers, name)?.id;
    if (id !== undefined) return this.at(id);
    const names = this.computers.map((computer) => computer.name).join(", ");
    throw new Refused(
      `You have no computer called ${name}. ${names === "" ? "This is the only one." : `There is ${names}.`}`,
    );
  }

  /** One by the id it has here, and by nothing else: an id is never read as a word. */
  at(id: string): There {
    const one = this.all.find(({ computer }) => computer.id === id);
    if (one === undefined) throw new Refused("That computer is no longer one of yours.");
    return one;
  }

  nameOf(id: string): string {
    return this.computers.find((one) => one.id === id)?.name ?? "a computer you removed";
  }

  /** Which way the line to it takes now, or null while there is none. */
  way(id: string): PortalWay | null {
    const at = this.links.at(id);
    return at === null ? null : wayOf(at);
  }

  /**
   * Until when it takes no work, by its hours or the person's word: a time, or null when only
   * somebody ends it. Undefined for one that takes work, or that should be back by now.
   */
  rests({ computer, online, said }: There): string | null | undefined {
    if (restingHere(computer) !== null) return null;
    if (online && said !== null) {
      const { times } = said.host ?? {};
      return times === undefined || times.takes ? undefined : times.until;
    }
    const { rests } = computer;
    if (online || rests == null) return undefined;
    const { until } = rests;
    return until === null || Date.parse(until) + LATE_MS > Date.now() ? until : undefined;
  }

  edit(
    id: string,
    change: Partial<
      Pick<Computer, "paused" | "restsHere" | "does" | "leaving" | "whose" | "reach" | "webTools">
    >,
  ): Computer {
    const { computer } = this.at(id);
    return this.#keep({ ...computer, ...change });
  }

  /** Puts back how one was paused, unless it was removed meanwhile, also when its id is another one's now. */
  protected pausedAsBefore({ id, key, paused }: Computer): void {
    const now = this.#knows(id);
    // One whose rest was handed to it meanwhile is not paused here any more.
    if (now?.key === key && now.paused !== null) this.edit(id, { paused });
  }

  /** Ends the line and the trust. What still runs there ends with it. */
  async remove(id: string, space = false): Promise<void> {
    const { computer } = this.at(id);
    if (this.links.answers(computer.id))
      await this.links
        .ask(computer.id, "POST", "/leave", JSON.stringify({ space }))
        .catch((error: unknown) => {
          // It is away, and learns it when it dials: its key opens nothing here any more.
          if (!(error instanceof Away)) throw error;
        });
    this.#forget(computer.id);
    await this.links.follow();
  }

  #forget(id: string): void {
    this.forgotten(id);
    this.#hosting.end(id);
    const kept = this.computers.find((one) => one.id === id)?.keeps === true;
    this.#input.shelf.forget(id);
    // Somebody has to keep this one up to date: the next home that may.
    const next = kept ? this.computers.find(({ may }) => may === "full-access") : undefined;
    if (next !== undefined) this.#input.shelf.keep({ ...next, keeps: true });
    this.said.delete(id);
    this.tell();
  }

  #keep(computer: Computer): Computer {
    this.#input.shelf.keep(computer);
    this.tell();
    return computer;
  }

  // Adding one that has Interfusion already.

  get joining(): Pick<Joining, "ends" | "requests" | "access"> {
    return this.#joining;
  }

  /** Lets another computer find this one and ask. `access` is the most work may do there. */
  async open(access: Access): Promise<number> {
    await this.links.follow(true);
    this.#finder ??= await found(this.#input.port, () => this.me);
    return this.#joining.open(access, () => void this.shut());
  }

  async shut(): Promise<void> {
    this.#finder?.close();
    this.#finder = null;
    if (this.#joining.ends !== null) this.#joining.close();
    if (!this.#closed) await this.links.follow(false);
  }

  async confirm(id: string, code: string): Promise<Computer> {
    const asked = named(
      this.joining.requests.map(({ from }) => from),
      id,
    );
    if (asked === undefined) throw new Refused(`${id} does not ask to join.`);
    const access = this.#joining.access;
    const { with: hello, key, address, same } = this.#joining.confirm(asked.id, code);
    const computer = this.#keep({
      ...this.#comes(hello, key, joined(address, asked.port), same),
      does: access,
    });
    await this.shut();
    return computer;
  }

  refuse(id: string): void {
    if (!this.#invitations.refuse(id)) this.#joining.refuse(id);
  }

  /** The computers that can be joined now, on this network or in the person's own Tailscale. */
  near(): Promise<ReadonlyArray<Near>> {
    return lookFor(this.#input.port, this.me.id);
  }

  async join(to: string | undefined): Promise<{ readonly host: Hello; readonly access: Access }> {
    this.#joiner?.close();
    this.#joiner = null;
    const all = to?.includes(":") === true ? [] : await this.near();
    const wanted = to?.toLowerCase();
    const near = all.filter(
      ({ hello }) => wanted === undefined || hello.name.toLowerCase() === wanted,
    );
    if (near.length > 1)
      throw new Refused(
        `Which one? ${near.map(({ hello }) => hello.name).join(", ")}. Say it with --to.`,
      );
    const at = near[0]?.address ?? (to === undefined ? undefined : to);
    if (at === undefined)
      throw new Refused(
        "No computer of yours can be found. On it, open Portal and press Add a computer. Both must be on the same Wi-Fi or in the same Tailscale account.",
      );
    const [host, port] = split(at, this.#input.port);
    this.#joiner = await Joiner.start(this.me, host, port, this.#knows).catch((error: unknown) => {
      if (error instanceof Refused) throw error;
      throw new Refused(
        `Can’t find ${to ?? at}. Put both computers on the same Wi-Fi and try again.`,
      );
    });
    return { host: this.#joiner.host, access: this.#joiner.access };
  }

  /** The person typed the code the other computer shows. It is shared only after their yes there. */
  async agree(code: string): Promise<Computer> {
    const joiner = this.#joiner;
    if (joiner === null) throw new Refused("Start with `interfusion machine join`.");
    if (code.replace(/\D/g, "") !== joiner.code) {
      joiner.close();
      this.#joiner = null;
      throw new Refused(
        `That is not the code this computer worked out, so this may not be ${joiner.host.name}. Nothing was shared. Start again.`,
      );
    }
    const { with: hello, key, address, same } = await joiner.wait();
    this.#joiner = null;
    const computer = this.#keep({
      ...this.#comes(hello, key, joined(address, hello.port), same),
      may: joiner.access,
    });
    await this.links.follow();
    return computer;
  }

  readonly #knows = (id: string) => this.computers.find((one) => one.id === id) ?? null;

  /**
   * What is written down of a computer that is added. `same`: it showed the key that the one of this
   * id had, so what that one may do goes on. Otherwise it is a new one, and the one before is removed
   * first, as if the person did it: its line, what it could do, and its chats, which go on here.
   */
  #comes(hello: Hello, key: string, address: string, same: boolean): Computer {
    const had = this.#knows(hello.id);
    if (had !== null && !same) {
      this.links.cut(hello.id);
      this.#forget(hello.id);
    }
    return {
      ...hello,
      name: this.#freeName(hello),
      kind: "computer",
      key,
      addresses: [address],
      may: same ? (had?.may ?? null) : null,
      does: same ? (had?.does ?? null) : null,
      paused: null,
      leaving: false,
      since: same ? (had?.since ?? now()) : now(),
      seenAt: now(),
    };
  }

  // Adding one with an invitation.

  get invitations(): ReadonlyArray<Invitation> {
    return this.#invitations.all;
  }
  get setups(): ReadonlyArray<PortalSetup> {
    return this.#invitations.setups;
  }

  /** Where a computer that is invited may try to reach this one, the nearest way first. */
  get reach(): ReadonlyArray<string> {
    const order: ReadonlyArray<PortalWay> = ["network", "tailscale", "address"];
    const name = NodeOS.hostname();
    return [
      ...this.links.addresses,
      // By its name too, for a network that gives it another address next week.
      ...(name.endsWith(".local") ? [`${name}:${this.#input.port}`] : []),
    ].toSorted((a, b) => order.indexOf(wayOf(parts(a).host)) - order.indexOf(wayOf(parts(b).host)));
  }

  /** Makes an invitation. Its words are given once: nothing here can say them again. */
  async invite(one: {
    readonly name: string | null;
    readonly by: "person" | "agent";
    readonly endsAt?: string | undefined;
    readonly most: number | null;
    readonly asks: boolean;
    readonly gives: Gives;
    /** Where it can be reached besides, as the person knows it: a public address, or their own VPN. */
    readonly at?: ReadonlyArray<string>;
  }): Promise<{ readonly invitation: Invitation; readonly words: string }> {
    const endsAt = one.endsAt ?? new Date(Date.now() + LASTS_MS).toISOString();
    if (Date.parse(endsAt) <= Date.now())
      throw new Refused("An invitation has to end at a time to come.");
    if (one.gives.hours !== null) hoursOf(one.gives.hours);
    if (!one.asks && one.gives.space === "whole" && one.gives.access === "full-access")
      throw new Refused(
        "A whole computer with full access is added only with your yes. Let it ask, or give less.",
      );
    const { at = [], ...rest } = one;
    const named = at.map((address) => {
      const [host, port] = split(address, this.#input.port);
      if (!/^[\w.:-]+$/.test(host) || !(port > 0 && port < 65_536))
        throw new Refused(
          `${address} is no address. Write a name or number, and :port if it is not ${LINK_PORT}.`,
        );
      return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    });
    const reach = [...new Set([...named, ...this.reach])];
    if (reach.length === 0)
      throw new Refused("This computer is in no network now, so no other one could reach it.");
    const made = this.#invitations.create({ ...rest, endsAt }, reach);
    await this.links.follow();
    return made;
  }

  async endInvitation(id: string): Promise<void> {
    this.#invitations.end(id);
    await this.links.follow();
  }

  /** The person's yes to a computer that came with an invitation. */
  async accept(id: string): Promise<void> {
    this.#invitations.accept(id, await whoCommits());
    await this.links.follow();
  }

  #invitedIn(
    { from }: Coming,
    key: string,
    { id: came, gives }: Invitation,
    address: string,
  ): void {
    // A computer of somebody else gets no project until the person ticks it.
    const { whose } = gives;
    const reach = gives.projects ?? (whose === "other" ? { others: false, projects: {} } : null);
    this.#input.shelf.keep({
      ...this.#comes(from, key, joined(address, from.port), false),
      does: gives.access,
      whose,
      reach,
      came,
    });
    void this.links
      .follow()
      .catch((error: unknown) => this.#input.fault("The line to a new computer", error));
  }

  /** The home this computer joined with that invitation, when the same line is run once more. */
  joinedWith(words: string): Computer | null {
    const { id } = readWords(words);
    return this.computers.find(({ came, may }) => came === id && may !== null) ?? null;
  }

  /** Calls home with an invitation. `join` waits for the yes there, when it needs one. */
  async callHome(words: string, coming: Omit<Coming, "from">) {
    const line = await Invited.call(words, { ...coming, from: this.me });
    try {
      const { home, asks } = await line.steps({ steps: allSteps("join") });
      const { id: came } = readWords(words);
      const join = async () => {
        try {
          const joined = await this.joinedHome({
            ...(await line.join()),
            came,
            address: line.address,
          });
          await line.steps({ steps: allSteps(null) });
          return joined;
        } finally {
          line.close();
        }
      };
      return { home, asks, join };
    } catch (error) {
      line.close();
      throw error;
    }
  }

  /** What home gave once its person said yes, here or to the program that called for this space. */
  async joinedHome({
    from,
    key,
    gives,
    git,
    came,
    address,
  }: Joined): Promise<{ readonly computer: Computer; readonly gives: Welcome["gives"] }> {
    const computer = this.#keep({
      ...this.#comes(from, key, address, false),
      may: gives.access,
      came,
      ...(this.computers.some((one) => one.keeps === true && one.id !== from.id)
        ? {}
        : { keeps: true }),
    });
    if (gives.hours !== null) this.#hours.set(gives.hours, "home");
    if (git !== undefined) await commitsAs(git);
    await this.links.follow();
    return { computer, gives };
  }

  /** Until that computer answers, or every way to it was tried again and none led there. */
  async reaches(id: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((ended) => {
      timer = setTimeout(ended, REACHES_MS);
    });
    await Promise.race([this.links.back(id), late]);
    clearTimeout(timer);
    return this.links.answers(id);
  }

  // What the others say, and what this one says to them.

  tell(): void {
    if (this.#closed) return;
    this.news();
    for (const heard of this.#listeners) heard();
  }

  protected news(): void {
    for (const tell of this.#tellers) tell();
  }

  /** When this computer takes work, and changes to that made here. */
  get hours(): Pick<Hours, "now" | "set" | "rest" | "begin"> {
    return this.#hours;
  }

  #signing(
    home: string,
    kind: AgentKind,
    instanceId: string,
    version: string | null,
  ): SigningThere {
    const { signing, tokens } = this.#input;
    return {
      kind,
      version,
      signIn: signing.signIn(instanceId),
      install: signing.install(instanceId),
      token: tokens.about(kind),
      yours: tokens.madeBy(kind) === home,
    };
  }

  #about(computer: Computer): Said {
    const { machine, rooms, agents, attachments, commit, jobs, space, programs } = this.#input;
    const { load, cores, memory, disk } = machine.room;
    return {
      hello: this.me,
      version: this.version,
      commit,
      ...(programs === null
        ? {}
        : {
            program: {
              id: programs.current,
              failed: programs.failed,
              yours: this.#takesFrom(computer),
            },
          }),
      speaks: SPEAKS,
      addresses: this.links.addresses,
      host:
        computer.may === null
          ? null
          : {
              files: attachments.folder,
              working: this.#hosting.of(computer.id),
              // Rounded, so that nothing is told that nobody would see.
              load: Math.round(load * 2) / 2,
              cores,
              freeMb: Math.round(rooms.freeMb / 256) * 256,
              totalMb: Math.round(memory.total_mb),
              diskFreeMb: Math.round(disk.free_mb / 1_024) * 1_024,
              busy: this.#input.history.hour(),
              jobs: jobs(),
              times: this.#hours.now,
              space: space?.now() ?? { kind: "whole" },
              ...(space?.unwatched() === true ? { unwatched: true } : {}),
              agents: agents().map((one) => {
                const { agent, about } = one;
                const { instanceId, kind } = agent;
                const why = notReady(one);
                const version = about !== null && "version" in about ? about.version : null;
                const models = about !== null && "models" in about ? about.models : [];
                return {
                  instanceId,
                  ready: why === null,
                  mb: rooms.size({ instanceId, projectId: null }),
                  why,
                  model: models.find(({ usual }) => usual)?.id ?? null,
                  signing: this.#signing(computer.id, kind, instanceId, version),
                };
              }),
            },
    };
  }

  /** Hears what a computer says about itself for as long as it answers. */
  async #follow(id: string): Promise<void> {
    if (this.#followed.has(id)) return;
    this.#followed.add(id);
    while (this.links.answers(id) && !this.#closed) {
      try {
        await this.#hear(id);
      } catch (error) {
        if (!(error instanceof Away) && this.links.answers(id) && !this.#closed) {
          this.#input.fault(`${this.nameOf(id)} could not be followed`, error);
          break;
        }
      }
      // The line it spoke on ended. Another one may be there already.
      await NodeTimersPromises.setTimeout(100);
    }
    this.#followed.delete(id);
  }

  async #hear(id: string): Promise<void> {
    // First which of its chats still count here, so that it ends the others.
    if (this.computers.find((one) => one.id === id)?.does != null) {
      const chats = JSON.stringify(this.chatsAt(id));
      (await this.ask(id, "POST", "/agent/keep", chats)).stream.resume();
    }
    const { stream } = await this.ask(id, "GET", "/about");
    for await (const line of lines(stream)) {
      const computer = this.computers.find((one) => one.id === id);
      if (computer === undefined) return;
      const said = aboutIn(computer.name, line);
      this.said.set(id, said);
      this.heardFrom(id, said);
      if (computer.restsHere === true && said.host?.times !== undefined)
        this.#handsOver(computer).catch((error: unknown) =>
          this.#input.fault(`${computer.name} was not told to rest`, error),
        );
      const { platform } = said.hello;
      const name = this.#newName(computer, said.hello.name);
      const addresses = [...new Set([...said.addresses, ...computer.addresses])].slice(0, 12);
      const { times } = said.host ?? {};
      // Kept, so that one that is shut down for the day is not taken for one that is away.
      const rests = times === undefined || times.takes ? null : { until: times.until };
      const next = {
        ...computer,
        name,
        platform,
        addresses,
        seenAt: now(),
        ...(rests === null && computer.rests == null ? {} : { rests }),
      };
      if (JSON.stringify({ ...next, seenAt: "" }) !== JSON.stringify({ ...computer, seenAt: "" }))
        this.#input.shelf.keep(next);
      this.tell();
    }
  }

  /** Whether somebody who types this means this computer, another one, or all of them. */
  #taken(id: string, wanted: string): boolean {
    const same = (one: string) => one.toLowerCase() === wanted.toLowerCase();
    return (
      [this.me.name, ...WORDS_FOR_COMPUTERS].some(same) ||
      this.computers.some((one) => one.id !== id && same(one.name))
    );
  }
  /** A computer may change its name, but not to one the person calls another one by. */
  #newName({ id, name }: Computer, wanted: string): string {
    return this.#taken(id, wanted) ? name : wanted;
  }
  /** What a new one is called here: what it says, with a number behind it when that is taken. */
  #freeName({ id, name }: Hello): string {
    let free = name;
    for (let n = 2; this.#taken(id, free); n += 1) free = `${name} ${n}`;
    return free;
  }

  async #answer(id: string, asked: Asked): Promise<void> {
    const computer = this.computers.find((one) => one.id === id)!;
    const { machine, ready, stop, env } = this.#input;
    const { method, path, stream } = asked;
    if (path === "/about") {
      await this.#input.met();
      if (stream.destroyed) return;
      stream.respond({ ":status": 200 });
      let last = "";
      const tell = () => {
        const known = this.computers.find((one) => one.id === id);
        if (known === undefined || stream.closed || stream.destroyed) return;
        const next = JSON.stringify(this.#about(known));
        if (next !== last) stream.write(`${next}\n`);
        last = next;
      };
      this.#tellers.add(tell);
      stream.once("close", () => this.#tellers.delete(tell));
      return tell();
    }
    if (method === "POST" && path === "/leave") {
      const { space } = await jsonOrNothing<{ space: boolean }>(stream);
      answerJson(asked, {});
      this.#forget(id);
      // With its last home gone, a space that was made for it has nothing left to do.
      if (space === true && !this.computers.some(({ may }) => may !== null))
        this.#input.space?.end();
      return this.links.follow();
    }
    if (method === "PUT" && path === "/program") return this.#takeProgram(computer, asked);
    if (method === "POST" && path === "/program/keep") {
      if (this.#takesFrom(computer)) this.#input.programs?.keep();
      return answerJson(asked, {});
    }
    if (await this.asksHere(computer, asked)) return;
    const { may } = computer;
    if (may !== null) {
      // What went on when its hours ended goes on; only what is new waits for the next ones.
      if (method === "POST" && path === "/copy" && !this.#hours.now.takes)
        throw new Refused(`${this.me.name} takes no work now. ${backAt(this.#hours.now.until)}`);
      if (await this.#hosting.answer(id, may, asked)) return;
      if (method === "POST" && path === "/history")
        return answerJson(asked, this.#input.history.answer(id, await json<Since>(stream)));
      if (method === "POST" && path === "/ready") {
        const { check } = await json<{ check?: ReadyCheckKind }>(stream);
        return answerJson(asked, await ready({ name: computer.name, may }, check));
      }
      if (method === "POST" && path === "/hours") {
        const { hours, rest, begin } = await json<HoursAsked>(stream);
        if (hours !== undefined) this.#hours.set(hours, "home");
        if (rest !== undefined) {
          this.#hours.rest(rest.until, "home", rest.why);
          if (rest.running === "stop") this.#hosting.stopAll(id);
        }
        if (begin === true) this.#hours.begin("home");
        return answerJson(asked, this.#hours.now);
      }
      if (method === "POST" && path === "/signing")
        return answerJson(asked, await this.#sign(computer, await json<SigningAsked>(stream)));
    }
    const powers = ["/run", "/path", "/job/stop", "/update", "/space"];
    if (powers.includes(path) && may !== "full-access")
      throw new Refused(
        `Commands and files from here need full access on ${this.me.name}. The person gives it when the computer joins.`,
      );
    if (method === "POST" && path === "/job/stop") {
      stop((await json<{ job: string }>(stream)).job);
      return answerJson(asked, {});
    }
    if (method === "POST" && path === "/space") {
      if (this.#input.space === null)
        throw new Refused(
          `The agents on ${this.me.name} have the whole computer, so there is no space to change.`,
        );
      const space = this.#input.space.set(await json<Partial<Size>>(stream));
      this.news();
      return answerJson(asked, space);
    }
    if (await reached({ home: id, machine, env }, asked)) return;
    throw new Refused(
      may === null
        ? `${this.me.name} takes no work from here.`
        : `${this.me.name} does not know ${path}. Update Interfusion there.`,
    );
  }

  /** A new program can do all that this account can, so it comes from one home, with full access. */
  #takesFrom({ may, keeps }: Computer): boolean {
    return may === "full-access" && keeps === true;
  }

  /** Home brings this computer to the program it speaks. */
  async #takeProgram(home: Computer, asked: Asked): Promise<void> {
    const { programs, again, jobs } = this.#input;
    if (programs === null) throw new Refused(`Interfusion on ${this.me.name} updates itself.`);
    if (!this.#takesFrom(home))
      throw new Refused(
        `${this.me.name} takes its program from another computer, or is updated there with \`interfusion-portal update\`.`,
      );
    const bytes = await whole(asked.stream);
    // What works for another home would end with it too.
    if (this.hosted.length > 0 || jobs().length > 0)
      throw new Refused(`${this.me.name} is at work. It is updated after that.`);
    const id = await programs.take(bytes);
    asked.stream.once("close", again);
    answerJson(asked, { id });
  }

  /** Keeps from where a sign-in was made once it worked, so that only that computer may end it. */
  #attribute(): void {
    const { signing, tokens } = this.#input;
    for (const { agent, about } of this.#input.agents()) {
      const { kind, instanceId } = agent;
      const { phase } = signing.signIn(instanceId);
      if (["starting", "waiting", "verifying"].includes(phase)) continue;
      const from = this.#signingFrom.get(kind);
      this.#signingFrom.delete(kind);
      if (phase === "succeeded" && from !== undefined) tokens.made(kind, from);
      const out = about !== null && "signedIn" in about && !about.signedIn;
      if (out && phase !== "succeeded" && tokens.about(kind) === null) tokens.made(kind, null);
    }
  }

  /**
   * Another computer may sign an AI in where nobody is signed in, and end what was made from there.
   * What somebody else made here is replaced or ended only with full access.
   */
  #maySign({ id, may }: Computer, asked: SigningAsked): void {
    if (may === "full-access") return;
    const { signing, tokens, agents } = this.#input;
    const { instanceId, kind } = signing.agent(asked.agent);
    const known = agents().find((one) => one.agent.instanceId === instanceId);
    const about = known?.about ?? null;
    const name = NAMED[kind];
    const no = (what: string) => {
      throw new Refused(`${what} on ${this.me.name}. That needs full access there.`);
    };
    const from = this.#signingFrom.get(kind);
    if (["give", "cancel"].includes(asked.do) && from !== id)
      no(`The sign-in to ${name} that goes on was not begun from here`);
    if (asked.do === "start" && from !== undefined && from !== id)
      no(`Somebody else signs in to ${name} just now`);
    if (["install", "cancel-install"].includes(asked.do) && about !== null && "version" in about)
      no(`${name} is installed already`);
    const signedIn =
      tokens.about(kind) !== null ||
      (about !== null && "signedIn" in about && about.signedIn) ||
      (known?.found ?? []).some(({ used }) => used);
    if (["start", "token", "out"].includes(asked.do) && signedIn && tokens.madeBy(kind) !== id)
      no(`Somebody else signed in to ${name}`);
  }

  /** Signs out of every AI that was signed in to from another computer, before Portal goes from here. */
  async signOutGuests(): Promise<ReadonlyArray<string>> {
    const { signing, tokens, agents } = this.#input;
    const out: Array<string> = [];
    for (const { agent } of agents()) {
      const { kind, instanceId } = agent;
      if (tokens.madeBy(kind) === null) continue;
      if (tokens.about(kind) === null) await signing.signOut(instanceId);
      else tokens.remove(kind);
      tokens.made(kind, null);
      out.push(NAMED[kind]);
    }
    return out;
  }

  /** Whether somebody signs in to an AI here just now. */
  get signingGoesOn(): boolean {
    const { signing, agents } = this.#input;
    return agents().some(({ agent }) =>
      ["starting", "waiting", "verifying"].includes(signing.signIn(agent.instanceId).phase),
    );
  }

  /** Signs in or out here, as the person at another computer says. */
  async #sign(home: Computer, asked: SigningAsked): Promise<SigningThere> {
    this.#maySign(home, asked);
    const { signing, tokens, agents } = this.#input;
    const { instanceId, kind } = signing.agent(asked.agent);
    const token = tokens.about(kind) !== null;
    if (asked.do === "start") {
      if (token)
        throw new Refused("It uses the token you gave this computer. Take that away first.");
      this.#signingFrom.set(kind, home.id);
      signing.start(instanceId, asked.way, false);
    } else if (asked.do === "give") signing.give(instanceId, asked.id, asked.text);
    else if (asked.do === "cancel") signing.cancel(instanceId, asked.id);
    else if (asked.do === "token") {
      tokens.set(kind, asked.text, asked.endsAt);
      tokens.made(kind, home.id);
      await this.#input.lookAt(instanceId);
    } else if (asked.do === "install") signing.startInstall(instanceId);
    else if (asked.do === "cancel-install") signing.cancelInstall(instanceId, asked.id);
    else if (asked.do === "out") {
      if (token) {
        tokens.remove(kind);
        await this.#input.lookAt(instanceId);
      } else await signing.signOut(instanceId);
      tokens.made(kind, null);
    } else throw new Refused("This computer does not know how to do that. Update it.");
    this.news();
    const about = agents().find((one) => one.agent.instanceId === instanceId)?.about ?? null;
    const version = about !== null && "version" in about ? about.version : null;
    return this.#signing(home.id, kind, instanceId, version);
  }

  // What this one asks of another.

  async setHours(place: string, said: HoursAsked): Promise<PortalTimes> {
    if (said.hours !== undefined) hoursOf(said.hours);
    const { times } = this.at(place).said?.host ?? {};
    if (times === undefined) return this.#restHere(place, said);
    const { stream } = await this.ask(place, "POST", "/hours", JSON.stringify(said));
    return timesIn(this.nameOf(place), await json(stream));
  }

  /**
   * A rest of a computer that knows no hours, or that was not heard since this one started: nothing
   * is sent there, and it is told once it can be. Whoever ends it here ends it for good.
   */
  #restHere(place: string, { rest, begin }: HoursAsked): PortalTimes {
    const { name } = this.at(place).computer;
    if (rest === undefined && begin !== true)
      throw new Refused(`${name} knows no hours yet. Update it first.`);
    if (rest?.until === "hours")
      throw new Refused(`${name} knows no hours yet, so it rests until you start it.`);
    if (rest === undefined) this.edit(place, { paused: null, restsHere: false });
    else {
      this.edit(place, { paused: rest.why ?? "you let it rest", restsHere: true });
      if (rest.running === "stop") this.stopsAt(place);
    }
    return restingHere(this.at(place).computer) ?? TAKES;
  }
  /** Stops what works on that computer for this one, when it cannot be told to do so itself. */
  protected stopsAt(_place: string): void {}

  /** Tells a computer that knows hours by now of the rest that was kept here for it. */
  async #handsOver({ id, paused }: Computer): Promise<void> {
    if (this.#handing.has(id)) return;
    this.#handing.add(id);
    try {
      const why = paused ?? undefined;
      await this.setHours(id, { rest: { until: "started", running: "finish", why } });
      this.edit(id, { paused: null, restsHere: false });
    } catch (error) {
      // It is told the next time it says something.
      if (!(error instanceof Away)) throw error;
    } finally {
      this.#handing.delete(id);
    }
  }

  async setSpace(place: string, wanted: Partial<Size>): Promise<PortalSpace> {
    const { stream } = await this.ask(place, "POST", "/space", JSON.stringify(wanted));
    return spaceIn(this.nameOf(place), await json(stream));
  }

  async sign(place: string, asked: SigningAsked): Promise<SigningThere> {
    const { stream } = await this.ask(place, "POST", "/signing", JSON.stringify(asked));
    return signingIn(this.nameOf(place), await json(stream));
  }

  /** How an AI is signed in on another computer, as it last said. */
  signingAt(place: string, instanceId: string): SigningThere {
    const { computer, said } = this.at(place);
    const agent = said?.host?.agents.find((one) => one.instanceId === instanceId);
    if (agent === undefined) throw new Away(`${computer.name} does not answer right now.`);
    if (agent.signing === undefined)
      throw new Refused(`${computer.name} cannot be signed in from here yet. Update it first.`);
    return agent.signing;
  }

  /** Whether something here is not to be cut off: work, or its end, which home has not heard yet. */
  get busy(): boolean {
    return this.hosted.length > 0 || this.signingGoesOn || this.#hosting.unheard;
  }

  /** What works here for the other computers. */
  get hosted(): Hosting["all"] {
    return this.#hosting.all;
  }

  /** Whether that was work of another computer. It is stopped then. */
  stopHosted(chat: string): boolean {
    if (this.homeOf(chat) === null) return false;
    this.#hosting
      .stop(chat)
      .catch((error: unknown) => this.#input.fault("Work of another computer did not stop", error));
    return true;
  }

  /** The computer whose chat runs here with this id, and its answer to what the agent asks. */
  homeOf(chat: string): string | null {
    return this.#hosting.homeOf(chat);
  }
  async home(chat: string, way: Way, body: unknown): Promise<any> {
    const home = this.#hosting.homeOf(chat);
    if (home === null) throw new Refused("That chat does not run here.");
    const { stream } = await this.again(home, "POST", "/home", JSON.stringify({ chat, way, body }));
    return (await json<{ answer: unknown }>(stream)).answer;
  }

  protected async ask(...given: Parameters<Links["ask"]>): Promise<Told> {
    const told = await this.links.ask(...given);
    if (told.status === 409 || told.status === 500)
      throw refusedIn(this.nameOf(given[0]), await json(told.stream));
    return told;
  }

  /** Asks until it is answered: a computer that is away gets it when it is back. */
  protected again(...given: Parameters<Links["ask"]>): Promise<Told> {
    return this.still(given[0], () => this.ask(...given));
  }

  /**
   * Refuses once this computer was removed, also when another one has its id by now. What was meant
   * for the one before never goes to the one that came after it.
   */
  protected only(place: string): () => void {
    // One that joined once more and showed its key is the same, and keeps this.
    const since = this.#knows(place)?.since;
    return () => {
      if (since === undefined || this.#knows(place)?.since !== since)
        throw new Refused("The computer it was meant for was removed.");
    };
  }

  /** Does it once the computer answers, from the start again when the line breaks on the way. */
  protected async still<A>(place: string, does: () => Promise<A>): Promise<A> {
    const same = this.only(place);
    for (;;)
      try {
        return await does();
      } catch (error) {
        if (!(error instanceof Away) || this.#closed) throw error;
        // One that answered a moment ago is given that moment to dial again.
        await NodeTimersPromises.setTimeout(100);
        await this.links.back(place);
        same();
      }
  }
}

/** How an agent reaches home: its tools, the person's own, and its shell, which first reads a list. */
export type Way = "mcp" | "tool" | "ops" | "list";

/** What a computer without hours says of them. */
const TAKES: PortalTimes = { hours: null, most: null, takes: true, by: "hours", until: null };
/** The rest that is kept here for a computer that knows no hours, as others say it themselves. */
export const restingHere = ({ restsHere, paused }: Computer): PortalTimes | null =>
  restsHere === true && paused !== null
    ? { ...TAKES, takes: false, by: "person", why: paused }
    : null;

/** Until when a computer rests, in words. */
export const clock = (until: string | null): string =>
  until === null
    ? "somebody starts it again"
    : new Date(until).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
export const backAt = (until: string | null): string =>
  until === null ? "Somebody has to start it again." : `It is back at ${clock(until)}.`;

/** `host:port`, or a host alone, which listens where they all do. */
function split(address: string, port: number): readonly [string, number] {
  const [, host, own] = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(address) ?? [];
  return host === undefined
    ? [address.replace(/^\[|\]$/g, ""), port]
    : [host.replace(/^\[|\]$/g, ""), Number(own)];
}
const joined = (host: string, port: number): string => {
  const plain = host.replace(/^::ffff:(?=\d+\.)/, "");
  return plain.includes(":") ? `[${plain}]:${port}` : `${plain}:${port}`;
};
