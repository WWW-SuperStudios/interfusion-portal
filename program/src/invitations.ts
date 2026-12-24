/**
 * The words that add a new computer: where home is, a secret that is the first key of the line, and
 * the public half of a key that only home has. The secret shows who was invited. Whoever reads the
 * words has it, so home signs what only this line has, which is checked before anything is believed.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp2 from "node:http2";

import type { PortalFault, PortalSetup, PortalSetupStep } from "../lib/contracts/portal.ts";

import { guestIn, heardIn, refusedIn, welcomeIn } from "./answers.ts";
import { type Committer, whoCommits } from "./git.ts";
import type { Hello } from "./joining.ts";
import {
  answerJson,
  ask,
  type Asked,
  asking,
  Away,
  beats,
  dial,
  INVITED,
  json,
  lineOnly,
  lines,
} from "./link.ts";
import { hoursOf } from "./hours.ts";
import type { Access, Gives, Invitation } from "./model.ts";
import { Refused } from "./refused.ts";
import { UNSEEN } from "./visible.ts";
import { parts, type Tried, unreached } from "./ways.ts";

const DAY = 24 * 60 * 60_000;
export const LASTS_MS = DAY;
/** One that is over is still known by name this long, so its last user hears why. */
// As long as the list of invitations says it keeps one that ended.
const REMEMBERED_MS = 30 * DAY;
/** A computer that was added calls again when its line breaks. Silent for longer, its setup is over. */
// It may have to restart on the way, which takes as long as its person does.
const SILENT_MS = 30 * 60_000;
// One line in a mailbox may be run by anybody who reads it, and each run waits for the person's yes.
const WAITING = 20;
/** What a refusal says to the one who used it, and to the person at home. */
const NO: Record<"used" | "ended" | "over", string> = {
  used: "This invitation was used already. Make a new one on the home computer.",
  ended: "This invitation was ended. Make a new one on the home computer.",
  over: "This invitation is over. Make a new one on the home computer.",
};
const UNKNOWN =
  "The home computer does not know this invitation: it ended long ago, or belongs to another computer. Make a new one there.";

const PREFIX = "ip1_";
const made = (secret: string, what: string) =>
  Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      Buffer.from(secret, "base64url"),
      "",
      `interfusion ${what} 1`,
      32,
    ),
  ).toString("hex");
const same = (a: string, b: string) => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
};

/** What a home gets on a new computer, as the invitation says it to whoever owns that one. */
export type Promised = Pick<Gives, "space" | "access" | "hours" | "whose">;
/** What home signs: this line and no other. */
const signedOver = (only: Buffer) => Buffer.concat([Buffer.from("interfusion home 1\0"), only]);
/** Whether whoever answers on this line has the key that the invitation names. */
const isHome = (home: string, only: Buffer, signature: unknown): boolean =>
  typeof signature === "string" &&
  NodeCrypto.verify(
    null,
    signedOver(only),
    NodeCrypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: home }, format: "jwk" }),
    Buffer.from(signature, "base64url"),
  );
const NOT_HOME =
  "Something answered in place of the home computer, and could not show that it is the one that made this invitation. Nothing was told to it. Somebody else may have this line: end the invitation at home and make a new one.";

interface Words {
  readonly id: string;
  readonly secret: string;
  readonly gives: Promised;
  /** The public half of home's key for this invitation. */
  readonly home: string;
  /** What to call home before it said its name itself. */
  readonly name: string;
  readonly addresses: ReadonlyArray<string>;
}
/**
 * What the invitation gives, for the script on the new computer: it asks nothing the person said
 * already, and says what the home would get before its owner agrees. What home gives in the end has
 * to be the same.
 */
const saved = ({ space, access, hours, whose, room = {} }: Omit<Gives, "projects">): string =>
  Object.entries({
    space,
    access,
    much: room.much,
    cpus: room.cpus,
    memory_mb: room.memoryMb,
    disk_mb: room.diskMb,
    hours: hours ?? undefined,
    whose,
  })
    .flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]))
    .join(",");
/** Only letters, digits, `-` and `_`, so that no shell reads anything in it. */
export const written = (
  { id, secret, name, home, addresses }: Omit<Words, "gives">,
  gives: Omit<Gives, "projects">,
): string =>
  PREFIX +
  Buffer.from(JSON.stringify([id, secret, saved(gives), name, home, ...addresses])).toString(
    "base64url",
  );

/** From the least to the most. */
export const ACCESS: ReadonlyArray<Access> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
/**
 * The same read again. The setup scripts read it too, by simpler means, and say it before the yes.
 * So `readWords` takes only the one way in which a home writes it, where nobody reads anything else.
 */
function givesIn(said: string): Omit<Gives, "projects"> | null {
  const all = new Map(said.split(",").map((one) => one.split("=", 2) as [string, string]));
  const [space, whose, much] = [all.get("space"), all.get("whose"), all.get("much")];
  const access = ACCESS.find((one) => one === all.get("access"));
  if (space !== "sealed" && space !== "whole") return null;
  if (access === undefined) return null;
  if (whose !== "mine" && whose !== "other") return null;
  if (much !== undefined && much !== "little" && much !== "half" && much !== "most") return null;
  const hours = all.get("hours");
  const number = (name: string) => (all.has(name) ? { [name]: Number(all.get(name)) } : {});
  const {
    cpus,
    memory_mb: memoryMb,
    disk_mb: diskMb,
  } = {
    ...number("cpus"),
    ...number("memory_mb"),
    ...number("disk_mb"),
  } as Readonly<Record<string, number>>;
  return {
    space,
    access,
    hours: hours === undefined ? null : hoursOf(hours),
    room: {
      ...(much === undefined ? {} : { much }),
      ...(cpus === undefined ? {} : { cpus }),
      ...(memoryMb === undefined ? {} : { memoryMb }),
      ...(diskMb === undefined ? {} : { diskMb }),
    },
    whose,
  };
}

/** What work from another computer may do, for the person at either end. */
export const MAY: Record<Access, string> = {
  "approval-required": "ask before it changes or runs anything",
  "auto-accept-edits": "edit files by itself",
  auto: "go on by itself and ask before a risky step",
  "full-access": "do everything",
};
/** What the home would get, said to the owner of this computer before they agree. */
export const promised = ({ name, gives }: Pick<Words, "name" | "gives">): string =>
  [
    `This makes ${name} a home of this computer. It sends work here, and its agents may ${MAY[gives.access]}, ${gives.space === "sealed" ? "inside the sealed space and nowhere outside it" : "on the whole computer: they reach every file and program that this account does"}.`,
    ...(gives.access === "full-access"
      ? [
          `${name} itself may run commands, bring and take files and replace Portal ${gives.space === "sealed" ? "in the space" : "here"}, whenever it wants, until one of the two is removed.`,
        ]
      : []),
    gives.hours === null
      ? "It may send work at any hour that you do not forbid here."
      : `It may send work from ${gives.hours.replace("-", " to ")}.`,
  ].join("\n");

/** Which of the person's signed-in web tools the chats on a computer get, said before the yes to it. */
export const toolsThere = (whose: Gives["whose"]): string =>
  whose === "mine"
    ? "While a chat runs there, it can use the web tools you signed in to, through this computer."
    : "Its chats get none of the web tools you signed in to, unless you tick that for it later.";
/** Said before the yes to a computer that comes under the id of another one. */
export const inPlaceOf = (name: string): string =>
  `It has the id of ${name}, which is removed first: its chats go on on this computer with what came home, and what had not is lost. Say no if ${name} is still there.`;

/** Whether somebody typed an invitation and not six digits or a name. */
export const isInvitation = (words: string): boolean => words.trim().startsWith(PREFIX);

/** What an invitation holds. No refusal repeats it. */
export function readWords(words: string): Words {
  const broken = new Refused(
    "This invitation is not whole. Copy it again on the home computer, all of it.",
  );
  if (!isInvitation(words)) throw broken;
  let said: unknown;
  try {
    said = JSON.parse(Buffer.from(words.trim().slice(PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw broken;
  }
  if (!Array.isArray(said) || said.length < 6 || said.some((one) => typeof one !== "string"))
    throw broken;
  const [id, secret, about, name, home, ...addresses] = said as [
    string,
    string,
    string,
    string,
    string,
    ...Array<string>,
  ];
  const gives = givesIn(about);
  // The name is shown in a terminal, where some characters are commands.
  if (gives === null || UNSEEN.test(name) || !/^[\w-]{43}$/.test(home)) throw broken;
  // Said twice, in capitals, with an escape or with a name nobody knows, it would be read as one
  // thing by the script that asked the person, and as another here.
  if (written({ id, secret, name, home, addresses }, gives) !== words.trim()) throw broken;
  return { id, secret, gives, name, home, addresses };
}

/** What a computer says of itself when it comes with an invitation. */
export interface Coming {
  readonly from: Hello;
  readonly space: "sealed" | "whole";
}
export interface Progress {
  readonly steps: ReadonlyArray<PortalSetupStep>;
  readonly fault?: PortalFault;
}
/** What a computer gets once it is added. */
export interface Welcome {
  readonly from: Hello;
  readonly key: string;
  readonly gives: Pick<Gives, "space" | "access" | "hours">;
  /** Whose name the commits made there carry: the person's own, as Git has it at home. */
  readonly git?: Committer;
}

interface Kept {
  readonly all: () => ReadonlyArray<Invitation>;
  readonly keep: (one: Invitation) => void;
  readonly forget: (id: string) => void;
}
/** A computer that is one of the person's already. */
interface Known {
  readonly name: string;
  readonly answers: boolean;
  /** The invitation it came with. */
  readonly came: string | null;
}
interface Setup {
  readonly from: Hello;
  space: "sealed" | "whole";
  invitation: string;
  address: string;
  readonly at: string;
  changedAt: string;
  progress: Progress;
  over: ((yes: Welcome | string) => void) | null;
  added: boolean;
  gone: boolean;
}

/** The side that invites. */
export class Invitations {
  readonly #kept: Kept;
  readonly #me: () => Hello;
  readonly #known: (id: string) => Known | null;
  readonly #add: (coming: Coming, key: string, by: Invitation, address: string) => void;
  readonly #changed: () => void;
  readonly #setups = new Map<string, Setup>();

  constructor(input: {
    readonly kept: Kept;
    readonly me: () => Hello;
    readonly known: (id: string) => Known | null;
    /** Writes down a computer that was let in, before it hears so. */
    readonly add: (coming: Coming, key: string, by: Invitation, address: string) => void;
    readonly changed: () => void;
  }) {
    this.#kept = input.kept;
    this.#me = input.me;
    this.#known = input.known;
    this.#add = input.add;
    this.#changed = input.changed;
  }

  static state(one: Invitation): "open" | "used" | "ended" | "over" {
    if (one.endedAt !== null) return "ended";
    if (one.most !== null && one.used >= one.most) return "used";
    return Date.parse(one.endsAt) <= Date.now() ? "over" : "open";
  }

  /** The newest first, without those that were over long ago. */
  get all(): ReadonlyArray<Invitation> {
    return this.#kept.all().toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  get open(): boolean {
    return this.#kept.all().some((one) => Invitations.state(one) === "open");
  }
  line(id: string): string | null {
    return this.#kept.all().find((one) => one.id === id)?.line ?? null;
  }

  create(
    one: Pick<Invitation, "name" | "by" | "endsAt" | "most" | "asks" | "gives">,
    addresses: ReadonlyArray<string>,
  ): { readonly invitation: Invitation; readonly words: string } {
    for (const old of this.#kept.all()) {
      if (Date.parse(old.endedAt ?? old.endsAt) >= Date.now() - REMEMBERED_MS) continue;
      this.#kept.forget(old.id);
      // What came with it is shown by what it gave, which nobody knows any more.
      for (const [id, setup] of this.#setups)
        if (setup.invitation === old.id) this.#setups.delete(id);
    }
    const secret = NodeCrypto.randomBytes(32).toString("base64url");
    const pair = NodeCrypto.generateKeyPairSync("ed25519");
    const invitation: Invitation = {
      ...one,
      id: NodeCrypto.randomBytes(9).toString("base64url"),
      kind: "invitation",
      createdAt: new Date().toISOString(),
      used: 0,
      line: made(secret, "line"),
      proof: made(secret, "proof"),
      signs: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
      endedAt: null,
    };
    this.#kept.keep(invitation);
    this.#changed();
    const { name } = this.#me();
    const home = pair.publicKey.export({ format: "jwk" }).x!;
    const words = written({ id: invitation.id, secret, name, home, addresses }, one.gives);
    return { invitation, words };
  }

  end(id: string): void {
    const one = this.#find(id);
    if (one.endedAt === null) this.#kept.keep({ ...one, endedAt: new Date().toISOString() });
    for (const setup of this.#setups.values()) if (setup.invitation === id) setup.over?.(NO.ended);
    this.#changed();
  }

  #find(id: string): Invitation {
    const one = this.#kept.all().find((each) => each.id === id);
    if (one === undefined) throw new Refused(`There is no invitation ${id}.`);
    return one;
  }

  // The computers that came with one.

  get setups(): ReadonlyArray<PortalSetup> {
    const old = Date.now() - SILENT_MS;
    return [...this.#setups.values()].map((one): PortalSetup => {
      const { from, progress, invitation, space, at, changedAt } = one;
      const before = one.added ? null : this.#known(from.id);
      const { gives } = this.#find(invitation);
      const gone = one.gone && (!one.added || Date.parse(changedAt) < old);
      const checked = progress.steps.at(-1);
      return {
        id: from.id as PortalSetup["id"],
        invitation,
        name: from.name,
        platform: from.platform,
        ...(before === null ? {} : { replaces: before.name }),
        whose: gives.whose,
        space,
        access: gives.access,
        at,
        changedAt,
        state:
          progress.fault !== undefined
            ? "stopped"
            : checked?.step === "check" && checked.state === "done"
              ? "done"
              : one.over !== null
                ? "asks"
                : gone
                  ? "gone"
                  : "works",
        steps: progress.steps,
        ...(progress.fault === undefined ? {} : { fault: progress.fault }),
      };
    });
  }

  /** The person says yes. */
  accept(id: string, git: Committer | undefined): void {
    const setup = this.#setups.get(id);
    if (setup === undefined || setup.over === null)
      throw new Refused("No computer waits to be added under that name.");
    const one = this.#find(setup.invitation);
    const state = Invitations.state(one);
    if (state !== "open") {
      setup.over(NO[state]);
      this.#changed();
      throw new Refused(NO[state]);
    }
    const key = NodeCrypto.randomBytes(32).toString("hex");
    const { space, access, hours } = one.gives;
    this.#kept.keep({ ...one, used: one.used + 1 });
    this.#add(setup, key, one, setup.address);
    setup.added = true;
    setup.over({
      from: this.#me(),
      key,
      gives: { space, access, hours },
      ...(git === undefined ? {} : { git }),
    });
    // Whoever else ran the same line hears now that somebody was faster.
    if (Invitations.state(this.#find(one.id)) === "used")
      for (const other of this.#setups.values())
        if (other !== setup && other.invitation === one.id) other.over?.(NO.used);
    this.#changed();
  }

  /** Turns a computer away, or takes one that is through off the list. */
  refuse(id: string): boolean {
    const setup = this.#setups.get(id);
    if (setup === undefined) return false;
    setup.over?.(`${this.#me().name} said no.`);
    this.#setups.delete(id);
    this.#changed();
    return true;
  }

  /** What a computer asks on the line it opened with this invitation. */
  async answer(
    id: string,
    asked: Asked,
    line: { readonly address: string; readonly only: Buffer; readonly gone: AbortSignal },
  ): Promise<void> {
    const { address, only, gone } = line;
    const { path, stream } = asked;
    const say = (body: unknown, status = 200) => answerJson(asked, body, status);
    const one = this.#find(id);
    // First who answers here. It says nothing else, so whoever has the line may ask for it.
    if (path === "/invited/home") {
      const key = NodeCrypto.createPrivateKey({
        key: Buffer.from(one.signs, "base64url"),
        format: "der",
        type: "pkcs8",
      });
      return say({
        signature: NodeCrypto.sign(null, signedOver(only), key).toString("base64url"),
      });
    }
    const state = Invitations.state(one);
    const { secret, steps = [], fault, ...said } = guestIn("That computer", await json(stream));
    if (!same(made(secret, "proof"), one.proof)) return say({ refused: UNKNOWN }, 409);
    const { from } = said;
    if (from.id === this.#me().id)
      return say(
        { refused: `This is ${from.name} itself. Use the line on the computer you want to add.` },
        409,
      );
    const known = this.#known(from.id);
    // It was added with this invitation, and says how its setup goes on.
    const added = known?.came === id && path === "/invited/steps";
    if (state !== "open" && !added) return say({ refused: NO[state] }, 409);
    if (one.gives.space === "sealed" && said.space !== "sealed")
      return say({ refused: "This invitation is for a sealed space, not a whole computer." }, 409);
    // A computer says its own id. So it takes the place of one that is here only when that one is
    // silent, as when its space was made anew, and only with the person's yes to it.
    if (known !== null && !added && (known.answers || !one.asks))
      return say(
        {
          refused: `${this.#me().name} has a computer of this id already. Remove it there first, or use an invitation that asks.`,
        },
        409,
      );
    if (path === "/invited/steps") {
      const had = this.#setups.get(from.id);
      const waiting = [...this.#setups.values()].filter((each) => !each.added).length;
      if (had === undefined && !added && waiting >= WAITING)
        return say({ refused: "Too many computers wait there already." }, 409);
      const at = new Date().toISOString();
      const now = {
        space: said.space,
        invitation: id,
        address,
        changedAt: at,
        progress: { steps, ...(fault === undefined ? {} : { fault }) },
        added,
        gone: false,
      };
      const setup = had === undefined ? { from, at, over: null, ...now } : Object.assign(had, now);
      this.#setups.set(from.id, setup);
      gone.addEventListener("abort", () => {
        if (this.#setups.get(from.id) !== setup) return;
        setup.gone = true;
        setup.over = null;
        this.#changed();
      });
      say({ home: this.#me(), asks: one.asks, added });
      return this.#changed();
    }
    const setup = this.#setups.get(from.id);
    if (path !== "/invited" || setup === undefined || setup.added)
      return say({ refused: "Say hello first." }, 409);
    stream.respond({ ":status": 200 });
    const git = one.asks ? undefined : await whoCommits();
    const answer = await new Promise<Welcome | string | null>((resolve) => {
      setup.over = resolve;
      stream.once("close", () => resolve(null));
      this.#changed();
      // An invitation for longer may add without asking, which its maker chose.
      if (!one.asks) this.accept(from.id, git);
    });
    setup.over = null;
    this.#changed();
    if (answer !== null)
      stream.end(
        `${JSON.stringify(typeof answer === "string" ? { refused: answer } : { welcome: answer })}\n`,
      );
  }
}

/** The side that comes with one: it calls home at every address at once. */
export class Invited {
  readonly #session: NodeHttp2.ClientHttp2Session;
  readonly #coming: Coming;
  readonly #secret: string;
  /** What the invitation said to the person here. */
  readonly #gives: Promised;
  /** Where home answered. */
  readonly address: string;

  private constructor(input: {
    readonly session: NodeHttp2.ClientHttp2Session;
    readonly coming: Coming;
    readonly secret: string;
    readonly gives: Promised;
    readonly address: string;
  }) {
    this.#session = input.session;
    this.#coming = input.coming;
    this.#secret = input.secret;
    this.#gives = input.gives;
    this.address = input.address;
  }

  static async call(words: string, coming: Coming): Promise<Invited> {
    const { id, secret, gives, name, home, addresses } = readWords(words);
    const key = Buffer.from(made(secret, "line"), "hex");
    const tried: Array<Tried> = [];
    const tries = addresses.map(async (address) => {
      try {
        const socket = await dial({ ...parts(address), as: `${INVITED}${id}`, key, role: "ask" });
        const only = lineOnly(socket, id);
        const session = asking(socket);
        // What breaks here ends the question that was being asked, which says so.
        session.on("error", () => {});
        const { stream } = await ask(session, "POST", "/invited/home", "{}");
        const { signature } = await json<{ signature?: unknown }>(stream);
        if (isHome(home, only, signature)) return { address, session };
        session.destroy();
        throw new Refused(NOT_HOME);
      } catch (error) {
        if (error instanceof Refused) throw error;
        const { code = "", message } = error as NodeJS.ErrnoException;
        // It answered and does not know the key: a wrong home, or one that forgot it.
        if (/ALERT|SSL|decrypt/i.test(`${code} ${message}`)) throw new Refused(UNKNOWN);
        tried.push({ address, code });
        throw error;
      }
    });
    const first = await Promise.any(tries).catch((error: AggregateError) => {
      const no = error.errors.find((one) => one instanceof Refused);
      if (no !== undefined) throw no;
      throw new Unreached(unreached(name, tried));
    });
    for (const each of tries)
      each.then(
        ({ session }) => void (session === first.session || session.destroy()),
        // Why it did not answer there was kept above.
        () => undefined,
      );
    beats(first.session);
    return new Invited({ ...first, coming, secret, gives });
  }

  /** Tells home how far it is. `added`: the person said yes to it before. */
  async steps(
    progress: Progress,
  ): Promise<{ readonly home: Hello; readonly asks: boolean; readonly added: boolean }> {
    const { status, stream } = await this.#ask("/invited/steps", progress);
    const said = await json(stream);
    if (status !== 200) throw refusedIn("Home", said);
    return heardIn("Home", said);
  }

  /** Until the person at home said yes. */
  async join(): Promise<Welcome> {
    const { status, stream } = await this.#ask("/invited", {});
    if (status !== 200) throw refusedIn("Home", await json(stream));
    for await (const said of lines<{ readonly welcome?: unknown }>(stream)) {
      if (said.welcome !== undefined) return this.#asSaid(welcomeIn("Home", said.welcome));
      throw refusedIn("Home", said);
    }
    throw new Away("Home stopped answering before it said yes. Run the line again to go on.");
  }

  /** The person here agreed to what the invitation says, so home gets that and nothing else. */
  #asSaid(welcome: Welcome): Welcome {
    const { space, access, hours } = welcome.gives;
    const said = this.#gives;
    if (space !== said.space || access !== said.access || hours !== said.hours)
      throw new Refused(
        "Home wants something else here than its invitation says, so nothing was joined. Make a new invitation there.",
      );
    return welcome;
  }

  get open(): boolean {
    return !this.#session.destroyed && !this.#session.closed;
  }
  /** Until the line to home breaks. */
  closed(): Promise<void> {
    return new Promise((resolve) => {
      if (this.#session.destroyed) resolve();
      else this.#session.once("close", resolve);
    });
  }
  /** Ends it once all that was said has arrived. */
  close(): void {
    this.#session.close();
  }

  #ask(path: string, more: object) {
    const body = JSON.stringify({ ...this.#coming, ...more, secret: this.#secret });
    return ask(this.#session, "POST", path, body);
  }
}

/** No way led home. It says which were tried and what to do next. */
export class Unreached extends Refused {
  readonly fault: PortalFault;
  constructor(fault: PortalFault) {
    super(`${fault.words} ${fault.next}`);
    this.fault = fault;
  }
}
