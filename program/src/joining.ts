// Two computers get one key and both work out six digits from what they saw (numeric comparison, as
// Bluetooth pairs). Somebody in between shows each side another key, so the digits differ. The first
// side fixes its random part before it sees the other's, so nobody can try until two sets match.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp2 from "node:http2";

import { firstIn, hostIn, joinIn, secondIn } from "./answers.ts";
import { answerJson, ask, type Asked, json, strangerAt } from "./link.ts";
import type { Access } from "./model.ts";
import { Refused } from "./refused.ts";

/** What a computer says about itself before it is known. */
export interface Hello {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  /** Where it listens. */
  readonly port: number;
}
interface Joined {
  readonly with: Hello;
  readonly key: string;
  readonly address: string;
  /** It showed that it has the key that the computer of this id had here before. */
  readonly same: boolean;
}
/** A computer that asks to join this one. */
export interface Request {
  readonly from: Hello;
  readonly code: string;
  readonly at: string;
  /** What the person calls the one whose place it takes. It says that id without its key. */
  readonly replaces?: string;
}
/** The computers that are known already, by id. A computer says its own id, so that alone proves nothing. */
type Knows = (id: string) => { readonly name: string; readonly key: string } | null;

/** How long this computer can be found after the person asked for it. */
// As long as the person was told that this computer can be found.
export const FINDABLE_MS = 15 * 60_000;
const LABEL = "interfusion join 1";
const ITSELF = "That computer calls itself by the id of this one. A computer cannot join itself.";

const random = () => NodeCrypto.randomBytes(32).toString("base64url");
const digest = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([LABEL, ...parts]))
    .digest();
const pair = () => {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("x25519");
  return {
    open: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    secret: privateKey,
  };
};
const digits = (host: string, guest: string, first: string, second: string) =>
  String(digest("code", host, guest, first, second).readUInt32BE(0) % 1_000_000).padStart(6, "0");
const keyFrom = (secret: NodeCrypto.KeyObject, open: string, first: string, second: string) => {
  const shared = NodeCrypto.diffieHellman({
    privateKey: secret,
    publicKey: NodeCrypto.createPublicKey({
      key: Buffer.from(open, "base64url"),
      format: "der",
      type: "spki",
    }),
  });
  const salt = digest("salt", first, second);
  return Buffer.from(NodeCrypto.hkdfSync("sha256", shared, salt, LABEL, 32)).toString("hex");
};

/** Shows the key two computers had before, for this one exchange and from one side only. */
const had = (key: string, side: "host" | "guest", host: string, guest: string) =>
  NodeCrypto.createHmac("sha256", Buffer.from(key, "hex"))
    .update(digest("had", side, host, guest))
    .digest("base64url");

interface Knock {
  readonly from: Hello;
  readonly theirs: string;
  readonly own: ReturnType<typeof pair>;
  readonly mine: string;
  readonly address: string;
  readonly at: string;
  second: string | null;
  same: boolean;
  over: ((yes: boolean) => void) | null;
}

/** The side that lets others join. */
export class Joining {
  readonly #me: () => Hello;
  readonly #knows: Knows;
  /** What work from here may do on a computer that joins, and until when one can ask. */
  #open: { readonly access: Access; readonly ends: number; readonly timer: NodeJS.Timeout } | null =
    null;
  readonly #knocks = new Map<string, Knock>();
  readonly #changed: () => void;

  constructor(input: {
    readonly me: () => Hello;
    readonly knows: Knows;
    readonly changed: () => void;
  }) {
    this.#me = input.me;
    this.#knows = input.knows;
    this.#changed = input.changed;
  }

  get ends(): number | null {
    return this.#open?.ends ?? null;
  }

  /** The most that work from here may do on whoever joins now. */
  get access(): Access {
    if (this.#open === null) throw new Refused("Nobody can join now. Press Add a computer again.");
    return this.#open.access;
  }

  get requests(): ReadonlyArray<Request> {
    return [...this.#knocks.values()].flatMap((one) => {
      const { from, at, second, same } = one;
      if (second === null) return [];
      const before = same ? null : this.#knows(from.id);
      return [
        {
          from,
          code: this.#code(one),
          at,
          ...(before === null ? {} : { replaces: before.name }),
        },
      ];
    });
  }

  open(access: Access, over: () => void): number {
    if (this.#open !== null) clearTimeout(this.#open.timer);
    const ends = Date.now() + FINDABLE_MS;
    const timer = setTimeout(() => {
      this.close();
      over();
    }, FINDABLE_MS);
    timer.unref();
    this.#open = { access, ends, timer };
    this.#changed();
    return ends;
  }

  close(): void {
    if (this.#open !== null) clearTimeout(this.#open.timer);
    this.#open = null;
    for (const { over } of this.#knocks.values()) over?.(false);
    this.#knocks.clear();
    this.#changed();
  }

  /** What a computer that wants to join asks. */
  async answer(asked: Asked, address: string): Promise<void> {
    const say = (body: unknown, status = 200) => answerJson(asked, body, status);
    const open = this.#open;
    if (open === null) return say({ refused: "Nobody can join here now." }, 409);
    const me = this.#me();
    if (asked.path === "/who") return say(me);
    if (asked.path === "/join") {
      const { from, open: theirs } = joinIn("That computer", await json(asked.stream));
      if (from.id === me.id) return say({ refused: ITSELF }, 409);
      this.#knocks.get(from.id)?.over?.(false);
      const own = pair();
      const mine = random();
      const at = new Date().toISOString();
      const knock = { from, theirs, own, mine, address, at, second: null, same: false, over: null };
      this.#knocks.set(from.id, knock);
      const promise = digest("promise", own.open, theirs, mine).toString("base64url");
      return say({ from: me, open: own.open, promise, access: open.access });
    }
    const { id, second, was } = secondIn("That computer", await json(asked.stream));
    const knock = this.#knocks.get(id);
    if (knock === undefined) return say({ refused: "Ask to join again." }, 409);
    if (asked.path === "/join/second" && knock.second === null && second !== undefined) {
      knock.second = second;
      const key = this.#knows(id)?.key;
      const { own, theirs } = knock;
      knock.same = key !== undefined && was === had(key, "guest", own.open, theirs);
      // Only to one that has it: to anybody else it would be a thing to try keys on.
      say({
        first: knock.mine,
        ...(knock.same ? { was: had(key!, "host", own.open, theirs) } : {}),
      });
      return this.#changed();
    }
    if (asked.path !== "/join/wait" || knock.second === null)
      return say({ refused: "Ask to join again." }, 409);
    const yes = await new Promise<boolean>((resolve) => {
      knock.over = resolve;
      asked.stream.once("close", () => resolve(false));
    });
    say(yes ? { joined: true } : { refused: `${me.name} said no.` }, yes ? 200 : 409);
  }

  /** The person says it is theirs, by the code both computers show. */
  confirm(id: string, code: string): Joined {
    const knock = this.#knocks.get(id);
    if (knock === undefined || knock.second === null)
      throw new Refused("No computer with that name asks to join.");
    if (code.replace(/\D/g, "") !== this.#code(knock))
      throw new Refused("That is not the code it shows. If the two differ, it is not yours.");
    if (knock.over === null) throw new Refused(`Type this code on ${knock.from.name} first.`);
    this.#knocks.delete(id);
    const key = keyFrom(knock.own.secret, knock.theirs, knock.mine, knock.second);
    // Told after it is written down, so the first call of the other side finds itself known.
    setImmediate(() => knock.over!(true));
    this.#changed();
    return { with: knock.from, key, address: knock.address, same: knock.same };
  }

  refuse(id: string): void {
    this.#knocks.get(id)?.over?.(false);
    this.#knocks.delete(id);
    this.#changed();
  }

  #code({ own, theirs, mine, second }: Knock): string {
    return digits(own.open, theirs, mine, second!);
  }
}

/** The side that joins, from finding the other one until both agree. */
export class Joiner {
  readonly #session: NodeHttp2.ClientHttp2Session;
  readonly #key: string;
  readonly #me: string;
  readonly #address: string;
  readonly #same: boolean;
  readonly host: Hello;
  readonly code: string;
  /** What work from there may do here. */
  readonly access: Access;

  private constructor(input: {
    readonly session: NodeHttp2.ClientHttp2Session;
    readonly key: string;
    readonly me: string;
    readonly address: string;
    readonly same: boolean;
    readonly host: Hello;
    readonly code: string;
    readonly access: Access;
  }) {
    this.#session = input.session;
    this.#key = input.key;
    this.#me = input.me;
    this.#address = input.address;
    this.#same = input.same;
    this.host = input.host;
    this.code = input.code;
    this.access = input.access;
  }

  static async start(me: Hello, address: string, port: number, knows: Knows): Promise<Joiner> {
    const session = await strangerAt(address, port);
    // What breaks here ends the question that was being asked, which says so.
    session.on("error", () => {});
    const own = pair();
    const second = random();
    const said = hostIn(
      "That computer",
      await answerOf(session, "/join", { from: me, open: own.open }),
    );
    if (said.from.id === me.id) {
      session.destroy();
      throw new Refused(ITSELF);
    }
    const key = knows(said.from.id)?.key;
    const { first, was } = firstIn(
      "That computer",
      await answerOf(session, "/join/second", {
        id: me.id,
        second,
        ...(key === undefined ? {} : { was: had(key, "guest", said.open, own.open) }),
      }),
    );
    if (digest("promise", said.open, own.open, first).toString("base64url") !== said.promise) {
      session.destroy();
      throw new Refused("The other computer did not keep to what it said. Nothing was shared.");
    }
    return new Joiner({
      session,
      me: me.id,
      address,
      same: key !== undefined && was === had(key, "host", said.open, own.open),
      host: said.from,
      access: said.access,
      code: digits(said.open, own.open, first, second),
      key: keyFrom(own.secret, said.open, first, second),
    });
  }

  /** Until the person says yes on the other computer. */
  async wait(): Promise<Joined> {
    try {
      await answerOf(this.#session, "/join/wait", { id: this.#me });
      return { with: this.host, key: this.#key, address: this.#address, same: this.#same };
    } finally {
      this.#session.destroy();
    }
  }

  close(): void {
    this.#session.destroy();
  }
}

async function answerOf(
  session: NodeHttp2.ClientHttp2Session,
  path: string,
  body: unknown,
): Promise<unknown> {
  const { status, stream } = await ask(session, "POST", path, JSON.stringify(body));
  const said = await json<{ readonly refused?: string }>(stream);
  if (status !== 200) throw new Refused(said.refused ?? `It answered ${status}.`);
  return said;
}
