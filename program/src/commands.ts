/**
 * What Portal's own command asks, answered by whoever looks after the computers: Portal alone or
 * Interfusion. All words a person reads come from here, so both say the same.
 */
import * as NodePath from "node:path";

import { backAt, type Joined, type SigningThere, type There } from "./computers.ts";
import { type Here, LEAST_MB, type SealedSpace } from "./here.ts";
import type { Told } from "./holding.ts";
import type { Home } from "./home.ts";
import { hoursOf } from "./hours.ts";
import { ACCESS, inPlaceOf, Invitations, promised, readWords, Unreached } from "./invitations.ts";
import type { AgentKind, Invitation } from "./model.ts";
import { named } from "./named.ts";
import { Refused } from "./refused.ts";
import { linesFor } from "./releases.ts";
import type { Run, Runs } from "./runs.ts";
import { ENDED_AT } from "./signInTokens.ts";
import { parts, wayOf, WAYS } from "./ways.ts";

type Asked = Readonly<Record<string, unknown>>;
const AGENTS: Record<AgentKind, string> = { claude: "claudeAgent", codex: "codex" };
const NAMED: Record<AgentKind, string> = { claude: "Claude", codex: "Codex" };
/** What an agent may not do for the person: it is said once more where the person does it. */
const PERSON = new Set(["accept", "signin", "space", "remove", "answer", "join", "take", "leave"]);

const said = (input: Asked, name: string): string | undefined => {
  const value = input[name];
  if (value === undefined || typeof value === "string") return value;
  throw new Refused(`${name} is no text.`);
};
const must = (input: Asked, name: string): string => {
  const value = said(input, name);
  if (value === undefined || value === "") throw new Refused(`Say which ${name}.`);
  return value;
};
const oneOf = <A extends string>(all: ReadonlyArray<A>, value: string, what: string): A => {
  const one = all.find((each) => each === value);
  if (one === undefined) throw new Refused(`${what} is ${all.join(", ")}, not ${value}.`);
  return one;
};
/** The exit code when no way led home. */
const NO_WAY = 3;
const gb = (mb: number) => `${Math.round((mb / 1_024) * 10) / 10} GB`;
const day = (at: string) => at.slice(0, 16).replace("T", " ");

export class Commands {
  readonly #home: Home;
  readonly #runs: Runs;
  readonly #name: string;
  readonly #here: () => Here | null;
  readonly #sealed: SealedSpace | null;
  readonly #stepAside: (() => Promise<void>) | null;

  constructor(input: {
    readonly home: Home;
    readonly runs: Runs;
    /** Who answers: Interfusion or Portal. */
    readonly name: string;
    readonly here: () => Here | null;
    /** The space this runs in, when it is a sealed one. */
    readonly sealed: SealedSpace | null;
    /** Lets go of the folder for Interfusion. Null for Interfusion itself. */
    readonly stepAside: (() => Promise<void>) | null;
  }) {
    this.#home = input.home;
    this.#runs = input.runs;
    this.#name = input.name;
    this.#here = input.here;
    this.#sealed = input.sealed;
    this.#stepAside = input.stepAside;
  }

  /** Does one command. A refusal is an answer like any other, and ends with 1. */
  async *do(input: Asked, gone: AbortSignal): AsyncGenerator<Told> {
    try {
      const { do: name } = input;
      if (input["agent"] === true && PERSON.has(String(name)))
        throw new Refused(
          name === "take"
            ? "Only the person makes this computer a helper of another."
            : `Only the person does this. Ask them to type: interfusion-portal ${String(name)}`,
        );
      yield* this.#do(String(name), input, gone);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      yield { refused: error.message };
      // A script around this offers another way then.
      yield { exit: error instanceof Unreached ? NO_WAY : 1 };
    }
  }

  async *#do(name: string, input: Asked, gone: AbortSignal): AsyncGenerator<Told> {
    const home = this.#home;
    const place = () => home.find(must(input, "computer")).computer.id;
    switch (name) {
      case "step-aside":
        if (this.#stepAside === null) throw new Refused(`${this.#name} looks after this computer.`);
        yield { say: "Stepping aside." };
        return void (await this.#stepAside());
      case "invite":
        return yield* this.#invite(input);
      case "invitations":
        yield { json: home.invitations.map(shown) };
        if (home.invitations.length === 0) return yield { say: "You have no invitations." };
        for (const one of home.invitations) yield { say: invitationLine(one) };
        return;
      case "end":
        await home.endInvitation(must(input, "invitation"));
        return yield { say: "Ended. Nobody can use it any more." };
      case "accept": {
        const one = this.#waiting(must(input, "computer"));
        if (one.replaces !== undefined && input["replace"] !== true)
          throw new Refused(
            `${inPlaceOf(one.replaces)} If it is that one made anew, add --replace. If not, turn it away: interfusion-portal refuse "${one.name}"`,
          );
        await home.accept(one.id);
        const called = home.nameOf(one.id);
        return yield {
          say:
            called === one.name
              ? `${one.name} is one of yours now.`
              : `${one.name} is one of yours now. Another one has that name, so here it is called ${called}.`,
        };
      }
      case "refuse":
        home.refuse(this.#waiting(must(input, "computer")).id);
        return yield { say: "Turned away." };
      case "join":
        return yield* this.#join(must(input, "invitation"), input["yes"] === true);
      case "take":
        return yield* this.#take(must(input, "joined"));
      case "leave": {
        const out = await home.signOutGuests();
        return yield {
          say:
            out.length === 0
              ? "Nobody signed in here from home."
              : `Signed out: ${out.join(", ")}.`,
        };
      }
      case "reach":
        return yield* this.#reach();
      case "status":
        return yield* this.#status();
      case "list":
        yield { json: home.all.map((there) => this.#computer(there)) };
        if (home.all.length === 0)
          return yield {
            say: "You have no other computer. Add one with: interfusion-portal invite --whose mine",
          };
        for (const there of home.all) yield { say: this.#line(there) };
        return;
      case "run": {
        const { exit, said: words } = await home.run(
          place(),
          {
            command: must(input, "command"),
            folder: said(input, "in") ?? "~",
            person: input["agent"] !== true,
          },
          gone,
        );
        if (words !== "") yield { say: words.replace(/\n$/, "") };
        return yield { exit: exit ?? 1 };
      }
      case "send": {
        const file = NodePath.resolve(must(input, "folder"), must(input, "file"));
        const to = said(input, "to") ?? NodePath.basename(file);
        const sent = await home.sendFile(place(), file, to, input["replace"] === true, gone);
        return yield { say: `${sent.path} (${sent.bytes} bytes)` };
      }
      case "get": {
        const path = must(input, "file");
        const to = NodePath.resolve(
          must(input, "folder"),
          said(input, "to") ?? NodePath.basename(path),
        );
        const bytes = await home.getFile(place(), path, to, input["replace"] === true, gone);
        return yield { say: `${to} (${bytes} bytes)` };
      }
      case "start":
        return yield* this.#start(input, gone);
      case "runs":
        yield { json: this.#runs.all };
        if (this.#runs.all.length === 0) return yield { say: "You sent no work yet." };
        for (const one of this.#runs.all) yield { say: this.#runLine(one) };
        return;
      case "follow":
        return yield* this.#follow(must(input, "run"), gone);
      case "tell":
        await this.#runs.tell(must(input, "run"), must(input, "words"));
        return yield { say: "Said." };
      case "stop":
        await this.#runs.stop(must(input, "run"));
        return yield { say: "Stopping. What it committed stays on its branch." };
      case "answer": {
        const yes = oneOf(["yes", "no"], must(input, "yes-or-no"), "An answer") === "yes";
        this.#runs.answer(must(input, "run"), yes, said(input, "why") ?? null);
        return yield { say: yes ? "It goes on." : "It goes on without that." };
      }
      case "hours":
        return yield* this.#hours(input);
      case "rest":
        return yield* this.#rest(input);
      case "signin":
        return yield* this.#signIn(input, gone);
      case "remove":
        return yield* this.#remove(input);
      case "update": {
        const at = place();
        yield { note: `Bringing Portal to ${home.nameOf(at)}` };
        const { from, to } = await home.bringProgram(at);
        return yield { say: from === to ? "It had this version already." : "Updated." };
      }
      case "space":
        return yield* this.#space(input);
      case "wish":
        if (this.#sealed === null) throw new Refused("This is no sealed space.");
        return yield {
          say: this.#sealed
            .wish({
              busy: this.#home.busy,
              rests: this.#rests,
              hours: this.#home.hours.now.hours !== null || this.#home.hours.now.most !== null,
            })
            .trimEnd(),
        };
      default:
        throw new Refused(`${this.#name} does not know ${name}. Update it.`);
    }
  }

  // A helper.

  get #rests(): string | null | undefined {
    const { takes, until } = this.#home.hours.now;
    return takes ? undefined : until;
  }

  /** What home gave to the program that called for this space. */
  async *#take(text: string): AsyncGenerator<Told> {
    const { computer } = await this.#home.joinedHome(JSON.parse(text) as Joined);
    yield { say: `This computer helps ${computer.name} now.` };
  }

  async *#reach(): AsyncGenerator<Told> {
    const homes = this.#home.all.filter(({ computer }) => computer.may !== null);
    if (homes.length === 0)
      throw new Refused(
        "Portal here has no home. Make a new invitation on the home computer, and run its line.",
      );
    const answers = await Promise.all(homes.map((one) => this.#home.reaches(one.computer.id)));
    const n = answers.indexOf(true);
    const home = homes[Math.max(n, 0)]!;
    const at = this.#home.way(home.computer.id);
    if (n !== -1)
      return yield { say: `It reaches ${home.computer.name} over ${WAYS[at ?? "network"]}.` };
    const { words, next } = this.#home.faultOf(home) ?? {
      words: `${home.computer.name} does not answer.`,
      next: "",
    };
    yield { refused: `${words} ${next}` };
    yield { exit: NO_WAY };
  }

  async *#join(words: string, yes: boolean): AsyncGenerator<Told> {
    const here = this.#here();
    const had = this.#home.joinedWith(words);
    if (had !== null) return yield { say: `This computer helps ${had.name} already.` };
    if (!yes) {
      yield { say: promised(readWords(words)) };
      return yield { json: { wants: "yes" } };
    }
    yield { note: "Calling home" };
    const about = { space: here?.space ?? "whole" } as const;
    const { home, asks, join } = await this.#home.callHome(words, about);
    if (asks)
      yield {
        note: `Waiting for a yes on ${home.name}: press Add there, or type interfusion-portal accept "${this.#home.me.name}"`,
      };
    const { computer, gives } = await join();
    yield { json: { computer: computer.name, access: gives.access } };
    const at = this.#home.way(computer.id);
    yield {
      say: `This computer helps ${computer.name} now${at === null ? "" : `, over ${WAYS[at]}`}.`,
    };
  }

  async *#status(): AsyncGenerator<Told> {
    const home = this.#home;
    const now = home.hours.now;
    const homes = home.all.filter(({ computer }) => computer.may !== null);
    const helpers = home.all.filter(({ computer }) => computer.does !== null);
    yield {
      json: {
        by: this.#name,
        helps: homes.map((there) => this.#computer(there)),
        helpers: helpers.map((there) => this.#computer(there)),
        hours: now,
        working: home.hosted.length,
      },
    };
    if (home.all.length === 0) {
      const asked = home.invitations.some((one) => Invitations.state(one) === "open");
      return yield {
        say: asked
          ? "This computer is a home. Nobody used your invitation yet."
          : "This computer is neither a home nor a helper yet. `interfusion-portal invite --whose mine` makes it a home, `interfusion-portal join` a helper.",
      };
    }
    for (const there of homes) {
      const { computer, online } = there;
      const way = home.way(computer.id);
      const work = home.hosted.filter((one) => one.home === computer.id).length;
      const does = !now.takes
        ? `It takes no work now. ${backAt(now.until)}`
        : work === 0
          ? "It waits for work."
          : `It works on ${work} ${work === 1 ? "thing" : "things"}.`;
      const fault = home.faultOf(there);
      yield {
        say: online
          ? `A helper of ${computer.name}, over ${WAYS[way ?? "network"]}. ${does}`
          : `A helper of ${computer.name}, which does not answer now. ${fault === null ? "It is called again and again." : `${fault.words} ${fault.next}`}`,
      };
    }
    if (helpers.length > 0) {
      yield {
        say: `A home of ${helpers.length} ${helpers.length === 1 ? "computer" : "computers"}:`,
      };
      for (const there of helpers) yield { say: `  ${this.#line(there)}` };
    }
    if (this.#name !== "Portal") yield { note: `${this.#name} looks after it.` };
  }

  // A home.

  async *#invite(input: Asked): AsyncGenerator<Told> {
    const space = input["whole"] === true ? "whole" : "sealed";
    const access = said(input, "access");
    if (space === "whole" && access === undefined)
      throw new Refused(
        `Say with --access what work may do on a whole computer: ${ACCESS.join(", ")}. Agents there can read and change everything its account can.`,
      );
    const [until, computers, whose, hours] = ["until", "computers", "whose", "hours"].map((one) =>
      said(input, one),
    );
    if (whose === undefined)
      throw new Refused(
        "Say whose computer you add: --whose mine for your own, --whose other for somebody else's.",
      );
    const much = said(input, "much");
    if (much !== undefined && space === "whole")
      throw new Refused("A whole computer has no size to say. Leave out --much.");
    const asks = input["no-ask"] !== true;
    const longer = until !== undefined || computers !== undefined || !asks;
    if (longer && (input["agent"] === true || this.#stepAside === null))
      throw new Refused(
        "Only you make an invitation for longer, for more computers or without a yes. With Interfusion, that is in the app: HQ, Portal, Add a computer.",
      );
    if (computers !== undefined && computers !== "any" && !/^[1-9]\d{0,3}$/.test(computers))
      throw new Refused("--computers is a number, or any.");
    const { words, invitation } = await this.#home.invite({
      name: said(input, "name") ?? null,
      by: input["agent"] === true ? "agent" : "person",
      endsAt: until === undefined ? undefined : timeOf(until),
      most: computers === undefined ? 1 : computers === "any" ? null : Number(computers),
      asks,
      at: said(input, "at")?.split(",") ?? [],
      gives: {
        space,
        access: access === undefined ? "full-access" : oneOf(ACCESS, access, "--access"),
        hours: hours === undefined ? null : hoursOf(hours),
        ...(much === undefined
          ? {}
          : { room: { much: oneOf(["little", "half", "most"] as const, much, "--much") } }),
        whose: oneOf(["mine", "other"] as const, whose, "--whose"),
        projects: null,
      },
    });
    const lines = linesFor(words);
    yield { json: { invitation: shown(invitation), words, lines } };
    yield {
      say: `On the other computer, paste one of these. It holds a secret and works until ${day(invitation.endsAt)}.\n`,
    };
    yield { say: `macOS or Linux:\n${lines.unix}\n` };
    yield { say: `Windows, in PowerShell:\n${lines.windows}\n` };
    if (asks) yield { say: "When it calls, type here: interfusion-portal accept <its name>" };
    const ways = new Set(this.#home.reach.map((one) => wayOf(parts(one).host)));
    if (!ways.has("tailscale") && !ways.has("address") && input["at"] === undefined)
      yield {
        note: "Only a computer in the same network reaches this one. For one elsewhere, turn on Tailscale here first.",
      };
    yield {
      note: "To keep the invitation out of the shell's history there, leave it out of the line: it is asked for then.",
    };
  }

  #waiting(name: string) {
    const { setups } = this.#home;
    const asking = setups.filter(({ state }) => state === "asks");
    // The one that waits is meant before one of that name whose setup is over.
    const one = named(asking, name) ?? named(setups, name);
    if (one !== undefined) return one;
    const waits = asking.map((each) => each.name);
    throw new Refused(
      waits.length === 0
        ? "No computer waits to be added."
        : `${name} does not wait. These do: ${waits.join(", ")}.`,
    );
  }

  #computer(there: There) {
    const { computer, online, said: about } = there;
    const { id, name, platform, may, does, paused, whose, seenAt } = computer;
    const host = about?.host ?? null;
    return {
      id,
      name,
      platform,
      online,
      seenAt,
      whose: whose ?? null,
      helps: may !== null,
      access: does ?? may,
      paused,
      way: this.#home.way(id),
      restsUntil: this.#home.rests(there) ?? null,
      room:
        host === null
          ? null
          : {
              freeMb: host.freeMb,
              totalMb: host.totalMb,
              diskFreeMb: host.diskFreeMb,
              cores: host.cores,
              load: host.load,
            },
      space: host?.space ?? null,
      agents:
        host?.agents.map(({ instanceId, ready, why }) => ({ instanceId, ready, why })) ?? null,
      fault: this.#home.faultOf(there),
    };
  }

  #line(there: There): string {
    const { computer, online, said: about } = there;
    const host = about?.host ?? null;
    const rests = this.#home.rests(there);
    const fault = this.#home.faultOf(there);
    const way = this.#home.way(computer.id);
    const not = host?.agents.filter(({ ready }) => !ready).map(({ why }) => why) ?? [];
    const state =
      rests !== undefined
        ? `rests. ${backAt(rests)}`
        : fault !== null
          ? `${fault.words} ${fault.next}`
          : computer.paused !== null
            ? `paused: ${computer.paused}`
            : !online
              ? `does not answer. Last heard ${day(computer.seenAt)}`
              : about === null
                ? "answers"
                : host === null
                  ? "gives work to this one"
                  : `${gb(host.freeMb)} of ${gb(host.totalMb)} memory and ${gb(host.diskFreeMb)} disk free, ${host.working === 0 ? "nothing runs" : `${host.working} at work`}${not.length === 0 ? "" : `. ${not.join(" ")}`}`;
    const ends = this.#home.endingTokens
      .filter(({ place }) => place === computer.id)
      .map(({ kind, endsAt }) => `. Its token for ${NAMED[kind]} ends on ${endsAt.slice(0, 10)}`)
      .join("");
    return `${computer.name}${way === null ? "" : ` (${WAYS[way]})`}: ${state}${ends}`;
  }

  async *#start(input: Asked, gone: AbortSignal): AsyncGenerator<Told> {
    const access = said(input, "access");
    const notes: Array<string> = [];
    const run = await this.#runs.begin(
      {
        computer: must(input, "computer"),
        folder: NodePath.resolve(must(input, "folder"), said(input, "in") ?? "."),
        task: must(input, "task"),
        agent: oneOf(["claude", "codex"], said(input, "with") ?? "claude", "--with"),
        model: said(input, "model"),
        person: input["agent"] !== true,
        access: access === undefined ? undefined : oneOf(ACCESS, access, "--access"),
      },
      (words) => notes.push(words),
    );
    for (const words of notes) yield { note: words };
    yield { json: run };
    yield {
      say: `It works on ${this.#home.nameOf(run.place)} as ${run.id}, on the branch ${run.branch}.`,
    };
    if (input["quiet"] === true) return;
    yield { note: "Ctrl+C ends only the reading. The work goes on." };
    yield* this.#follow(run.id, gone);
  }

  async *#follow(name: string, gone: AbortSignal): AsyncGenerator<Told> {
    for await (const { kind, text } of this.#runs.follow(name, gone))
      yield kind === "words" || kind === "ended"
        ? { say: text }
        : kind === "asks"
          ? { say: `It asks: ${text}\nAnswer with: interfusion-portal answer ${name} yes` }
          : { note: text };
    if (gone.aborted) return;
    yield { exit: this.#runs.find(name).state === "done" ? 0 : 1 };
  }

  #runLine({ id, state, title, place, branch, why }: Run): string {
    return `${id}  ${state.padEnd(8)}  ${this.#home.nameOf(place)}  ${title}${branch === null ? "" : `  (${branch})`}${why === null ? "" : `\n  ${why}`}`;
  }

  /** An agent may let a computer rest, and never widen what its owner said. */
  #ownerSays(input: Asked): void {
    if (input["agent"] === true)
      throw new Refused("Only a person at this computer says when it works.");
  }

  async *#hours(input: Asked): AsyncGenerator<Told> {
    const first = must(input, "computer-or-hours");
    const words = said(input, "hours");
    if (words === undefined) {
      // On the computer itself.
      this.#ownerSays(input);
      const now = this.#home.hours.set(first, "here");
      return yield* this.#told(now, "This computer");
    }
    const at = this.#home.find(first).computer;
    const now = await this.#home.setHours(at.id, { hours: words });
    yield* this.#told(now, at.name);
  }
  async *#rest(input: Asked): AsyncGenerator<Told> {
    const name = said(input, "computer");
    const until = said(input, "until");
    const why = said(input, "why");
    const end = input["end"] === true;
    if (input["agent"] === true && !end && why === undefined)
      throw new Refused("Say why with --why, so the person knows.");
    const there = name === undefined ? null : this.#home.find(name);
    const now = there === null ? this.#home.hours.now : there.said?.host?.times;
    const ends = until === undefined ? null : oneOf(["hours", "start"] as const, until, "--until");
    const has = now?.hours != null || now?.most != null;
    const asked = (ends === null ? has : ends === "hours") ? "hours" : "started";
    if (there === null) {
      const { hours } = this.#home;
      if (end) this.#ownerSays(input);
      return yield* this.#told(
        end ? hours.begin("here") : hours.rest(asked, "here", why),
        "This computer",
      );
    }
    const { id, name: called } = there.computer;
    if (end && !there.online && there.computer.restsHere !== true)
      throw new Refused(`${called} does not answer. Start it there: interfusion-portal start`);
    const running = input["now"] === true ? "stop" : "finish";
    const change = end
      ? ({ begin: true } as const)
      : ({ rest: { until: asked, running, why } } as const);
    yield* this.#told(await this.#home.setHours(id, change), called);
  }
  *#told(now: ReturnType<Home["hours"]["set"]>, name: string): Generator<Told> {
    yield { json: now };
    const { hours, most, takes, until } = now;
    const both = [hours, most].filter((one) => one !== null);
    yield {
      say: `${name} takes work ${both.length === 0 ? "always" : `from ${both.join(" and ").replaceAll("-", " to ")}`}. ${takes ? "It takes work now." : `It takes none now. ${backAt(until)}`}`,
    };
  }

  async *#signIn(input: Asked, gone: AbortSignal): AsyncGenerator<Told> {
    const { computer } = this.#home.find(must(input, "computer"));
    const kind = oneOf(["claude", "codex"], must(input, "claude-or-codex"), "Who");
    const agent = AGENTS[kind];
    const at = computer.id;
    if (input["out"] === true) {
      const { token } = this.#home.signingAt(at, agent);
      await this.#home.sign(at, { agent, do: "out" });
      return yield {
        say:
          token === null
            ? `${NAMED[kind]} is signed out on ${computer.name}.`
            : `The token is gone from ${computer.name}. It counts at its maker until you end it: ${ENDED_AT[kind]}.`,
      };
    }
    if (input["token"] === true) {
      const text = must(input, "text");
      const ends = said(input, "ends");
      const { token } = await this.#home.sign(at, {
        agent,
        do: "token",
        text,
        endsAt: ends === undefined ? null : timeOf(ends),
      });
      return yield {
        say: `Only ${computer.name} has it. It ends on ${token!.endsAt.slice(0, 10)}. You end it at ${ENDED_AT[kind]}.`,
      };
    }
    if (typeof input["text"] === "string") {
      const { signIn } = this.#home.signingAt(at, agent);
      if (signIn.id === null) throw new Refused("No sign-in has begun there.");
      await this.#home.sign(at, { agent, do: "give", id: signIn.id, text: input["text"] });
    } else {
      if (computer.whose === "other")
        yield {
          note: `${computer.name} is somebody else's. An administrator of it can look into the running space and use this sign-in. Say \`--out\` when you are done.`,
        };
      await this.#home.sign(at, { agent, do: "start", way: said(input, "way") });
    }
    // Its page or code comes a moment later, and the end once the person is through.
    const showsStep = typeof input["text"] !== "string";
    const now = await this.#signInTurn(at, agent, gone, showsStep);
    if (now === null) return;
    yield { json: { phase: now.signIn.phase, step: now.signIn.step } };
    const { step, phase, words } = now.signIn;
    if (phase === "succeeded") return yield { say: `${NAMED[kind]} works on ${computer.name}.` };
    if (step === null) throw new Refused(words ?? "The sign-in ended.");
    if (step.kind === "key") yield { say: `It wants an API key.` };
    else yield { say: `Open this page here:\n${step.url}` };
    if (step.kind === "code") {
      yield { say: `And type this code there: ${step.code}` };
      const end = await this.#signInTurn(at, agent, gone, false);
      if (end === null) return;
      if (end.signIn.phase !== "succeeded")
        throw new Refused(end.signIn.words ?? "It did not work.");
      yield { say: `${NAMED[kind]} works on ${computer.name}.` };
    } else yield { json: { wants: step.kind === "key" ? "key" : "code" } };
  }
  /** Until the sign-in there has something to show, or is over. */
  #signInTurn(
    at: string,
    agent: string,
    gone: AbortSignal,
    showsStep: boolean,
  ): Promise<SigningThere | null> {
    return new Promise((resolve, reject) => {
      const look = () => {
        try {
          const now = gone.aborted ? null : this.#home.signingAt(at, agent);
          const { phase = "idle", step = null } = now?.signIn ?? {};
          const over = ["succeeded", "failed", "cancelled"].includes(phase);
          if (now === null || over || (showsStep && step !== null)) {
            quiet();
            resolve(now);
          }
        } catch (error) {
          quiet();
          reject(error as Error);
        }
      };
      const quiet = this.#home.listen(look);
      gone.addEventListener("abort", look, { once: true });
      look();
    });
  }

  async *#remove(input: Asked): AsyncGenerator<Told> {
    const at = this.#home.find(must(input, "computer")).computer;
    if (
      input["finish"] === true &&
      this.#runs.all.some((run) => run.place === at.id && run.endedAt === null)
    )
      throw new Refused(
        `Work of yours still runs on ${at.name}. Follow it, and remove the computer then.`,
      );
    yield { note: `Removing ${at.name}` };
    const left = await this.#home.removeWhole(at.id, input["anyway"] === true);
    yield { say: `${at.name} is no longer one of yours.` };
    for (const words of left) yield { say: words };
  }

  async *#space(input: Asked): AsyncGenerator<Told> {
    const number = (name: string): number | undefined => {
      const value = said(input, name);
      if (value === undefined) return undefined;
      if (!/^[1-9]\d{0,5}$/.test(value)) throw new Refused(`--${name} is a whole number.`);
      return Number(value);
    };
    const [cpus, memory, disk] = [number("cpus"), number("memory"), number("disk")];
    const at = this.#home.find(must(input, "computer")).computer;
    const wanted = {
      ...(cpus === undefined ? {} : { cpus }),
      ...(memory === undefined ? {} : { memoryMb: memory * 1_024 }),
      ...(disk === undefined ? {} : { diskMb: disk * 1_024 }),
    };
    const now =
      Object.keys(wanted).length === 0
        ? (this.#home.at(at.id).said?.host?.space ?? null)
        : await this.#home.setSpace(at.id, wanted);
    yield { json: now };
    if (now === null) throw new Refused(`${at.name} does not answer right now.`);
    if (now.kind === "whole") return yield { say: `The agents have all of ${at.name}.` };
    const size = (one: { cpus: number; memoryMb: number; diskMb: number }) =>
      `${one.cpus} ${one.cpus === 1 ? "processor" : "processors"}, ${gb(one.memoryMb)} memory, ${gb(one.diskMb)} disk`;
    yield {
      say: `${at.name}: ${size(now)}. At most ${size(now.most)}, at least ${gb(LEAST_MB)} memory.`,
    };
    if (now.coming !== undefined) yield { say: `Once nothing runs there: ${size(now.coming)}.` };
  }
}

/** A day or a moment a person typed. A day alone ends with it. */
function timeOf(words: string): string {
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(words) ? `${words}T23:59:59` : words);
  if (Number.isNaN(at)) throw new Refused(`${words} is no day. Write it like 2027-01-31.`);
  return new Date(at).toISOString();
}
const shown = ({ line: _, proof: __, signs: ___, ...one }: Invitation) => ({
  ...one,
  state: Invitations.state(one as Invitation),
});
const invitationLine = (one: Invitation) =>
  `${one.id}  ${Invitations.state(one).padEnd(5)}  until ${day(one.endsAt)}, used ${one.used} of ${one.most ?? "any"}, ${one.gives.space === "sealed" ? "sealed space" : "whole computer"}, ${one.gives.access}${one.asks ? "" : ", adds without asking"}${one.name === null ? "" : `  ${one.name}`}`;
