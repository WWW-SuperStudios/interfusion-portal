/**
 * The line between two of the person's computers. Both hold one key, made when they were paired,
 * and TLS proves it on both ends, so no address, certificate or network has to be trusted. Each
 * side may dial, and either way both can ask: a computer behind a router is reached through the
 * line it opened itself.
 */
import * as NodeHttp2 from "node:http2";
import * as NodeOS from "node:os";
import * as NodeTls from "node:tls";

import { Refused } from "./refused.ts";

/** Where a computer listens for the others. The same everywhere, so it can be found. */
export const LINK_PORT = 41_733;

/** Another computer, as far as the line needs to know it. */
export interface Peer {
  readonly id: string;
  readonly name: string;
  /** What both hold, in hex. */
  readonly key: string;
  readonly addresses: ReadonlyArray<string>;
  /** The id it knows this computer by; left out for the usual one. */
  readonly as?: string;
}
/** One thing another computer asks. Whoever answers it reads and ends the stream. */
export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly stream: NodeHttp2.ServerHttp2Stream;
}
export interface Told {
  readonly status: number;
  readonly type: string;
  readonly stream: NodeHttp2.ClientHttp2Stream;
}
/** Nobody answers there now. It may answer later. */
export class Away extends Refused {}

const TLS = {
  ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2",
  ecdhCurve: "X25519",
} as const;
/** Whoever dials says who will ask on this line: itself, or the one it called. */
const [ASK, ANSWER] = ["ask", "answer"] as const;
/** The name a computer dials with before it is known. Its key is no secret: the code protects. */
export const STRANGER = "join";
/** How a computer that was invited names the invitation it dials with. */
export const INVITED = "invite:";
const OPEN_KEY = Buffer.alloc(32);

// An address nobody has says nothing at all.
const DIAL_MS = 8_000;
/** The first try is at once; each next one waits twice as long, up to this. */
// A computer that comes back says so by calling itself; this is how long it may stay unnoticed.
const AGAIN_MS = 30_000;
/** A line that carries nothing still shows this often that somebody is there. */
// Only a question shows that a line is dead whose other end went without a word.
const BEAT_MS = 15_000;

/**
 * How much may be on its way before the other end has said that it arrived. HTTP/2 begins with
 * 64 KB, which over a Wi-Fi that takes 20 ms to answer is 3 MB a second, however fast it is.
 */
const ON_ITS_WAY = 16 * 1_024 * 1_024;
const SETTINGS = { settings: { initialWindowSize: ON_ITS_WAY } } as const;

/** Opens one encrypted line. Only the holder of the key gets one. */
export function dial(to: {
  readonly host: string;
  readonly port: number;
  readonly as: string;
  readonly key: Buffer;
  readonly role: typeof ASK | typeof ANSWER;
}): Promise<NodeTls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = NodeTls.connect({
      ...TLS,
      host: to.host,
      port: to.port,
      ALPNProtocols: [to.role],
      pskCallback: () => ({ psk: to.key, identity: to.as }),
      // The key names the computer; there is no certificate to compare with an address.
      checkServerIdentity: () => undefined,
      timeout: DIAL_MS,
    });
    const no = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("timeout", () => no(new Error(`${to.host} did not answer.`)));
    socket.once("error", no);
    socket.once("secureConnect", () => {
      socket.setTimeout(0).off("error", no);
      socket.setKeepAlive(true);
      resolve(socket);
    });
  });
}

/**
 * What only the two ends of this very line know (RFC 5705). Whoever sits between two lines of its
 * own has another one on each, so what is signed over it cannot be passed on.
 */
export const lineOnly = (socket: NodeTls.TLSSocket, about: string): Buffer =>
  socket.exportKeyingMaterial(32, "EXPORTER-interfusion-line-1", Buffer.from(about));

/** Asks on an open line. The computer that was asked serves it. */
export const asking = (socket: NodeTls.TLSSocket): NodeHttp2.ClientHttp2Session => {
  const session = NodeHttp2.connect("http://computer", {
    ...SETTINGS,
    createConnection: () => socket,
  });
  session.once("connect", () => session.setLocalWindowSize(ON_ITS_WAY));
  return session;
};

export const strangerAt = (host: string, port: number) =>
  dial({ host, port, as: STRANGER, key: OPEN_KEY, role: ASK }).then(asking);

export function ask(
  session: NodeHttp2.ClientHttp2Session,
  method: string,
  path: string,
  body?: string | Uint8Array | NodeJS.ReadableStream,
): Promise<Told> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ":method": method, ":path": path });
    stream.once("response", (headers) => {
      stream.off("error", reject);
      // What breaks afterwards ends the reading of it, which is where it is told.
      stream.on("error", () => {});
      resolve({
        status: Number(headers[":status"]),
        type: headers["content-type"] ?? "",
        stream,
      });
    });
    stream.once("error", reject);
    stream.once("close", () => reject(new Error("The line closed.")));
    if (body === undefined || typeof body === "string" || body instanceof Uint8Array)
      stream.end(body);
    else body.on("error", (error) => stream.destroy(error)).pipe(stream);
  });
}

/** All of an answer or a question. */
export async function whole(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Array<Buffer> = [];
  for await (const part of stream) parts.push(part as Buffer);
  return Buffer.concat(parts);
}
export const json = async <A = unknown>(stream: NodeJS.ReadableStream): Promise<A> =>
  JSON.parse((await whole(stream)).toString("utf8")) as A;

/** The same of a question that may say nothing, as an older computer asks it. */
export const jsonOrNothing = async <A extends object>(
  stream: NodeJS.ReadableStream,
): Promise<Partial<A>> => {
  const said = (await whole(stream)).toString("utf8");
  return said === "" ? {} : (JSON.parse(said) as A);
};

/** Each line of an answer that goes on, as it comes. */
export async function* lines<A = unknown>(stream: NodeJS.ReadableStream): AsyncGenerator<A> {
  let rest = "";
  for await (const part of stream.setEncoding("utf8")) {
    const all = (rest + String(part)).split("\n");
    rest = all.pop()!;
    for (const line of all) if (line !== "") yield JSON.parse(line) as A;
  }
}

export const answerJson = ({ stream }: Asked, body: unknown, status = 200): void => {
  if (stream.closed || stream.destroyed) return;
  stream.respond({ ":status": status, "content-type": "application/json" });
  stream.end(JSON.stringify(body));
};

interface Line {
  /** The lines this computer asks on; the newest is used, the others end when they are done. */
  /** Every line it answers on, older ones too while something still uses them. */
  readonly outs: Set<NodeHttp2.ClientHttp2Session>;
  out: NodeHttp2.ClientHttp2Session | null;
  /** The lines the other one asks on. */
  readonly in: Set<NodeHttp2.ServerHttp2Session>;
  /** Where it was tried last, and what came of it. */
  failed: ReadonlyArray<{ readonly address: string; readonly code: string }>;
  /** Where the other end of the newest one is, as this computer sees it. */
  at: string;
  wait: number;
  timer: NodeJS.Timeout | null;
  dialing: boolean;
  readonly waiting: Set<() => void>;
}

interface LinksInput {
  readonly id: string;
  readonly port: number;
  readonly peers: () => ReadonlyArray<Peer>;
  /** What a known computer asks. */
  readonly answer: (peer: Peer, asked: Asked) => void;
  /** What one that wants to join asks, while this computer may be found. */
  readonly stranger: (asked: Asked, address: string) => void;
  /** The key of an invitation, or null for one this computer does not know. */
  readonly invitation: (id: string) => string | null;
  /** Whether a computer may still come with one. */
  readonly invites: () => boolean;
  /** What one asks that came with it. `gone` ends when its line does. */
  readonly invited: (
    id: string,
    asked: Asked,
    line: { readonly address: string; readonly only: Buffer; readonly gone: AbortSignal },
  ) => void;
  readonly fault: (words: string, cause: unknown) => void;
  /** A computer began or ceased to answer. */
  readonly changed: (peerId: string) => void;
}

export class Links {
  readonly #input: LinksInput;
  readonly #lines = new Map<string, Line>();
  /** The first try at each, which says whether it is there at all. */
  readonly #tried = new Map<string, Promise<unknown>>();
  readonly #names = new WeakMap<object, string>();
  /** The computer whose key a line that came in was opened with. */
  readonly #met = new WeakMap<object, Peer>();
  /** The lines of computers that are no peer yet. */
  readonly #guests = new Set<NodeHttp2.ServerHttp2Session>();
  readonly #beat: NodeJS.Timeout;
  #server: NodeTls.Server | null = null;
  #findable = false;
  #closed = false;

  constructor(input: LinksInput) {
    this.#input = input;
    this.#beat = setInterval(() => {
      for (const { outs } of this.#lines.values()) for (const out of outs) beat(out);
    }, BEAT_MS);
    this.#beat.unref();
  }

  /** Where the others can try to reach this computer now. */
  get addresses(): ReadonlyArray<string> {
    return Object.values(NodeOS.networkInterfaces())
      .flatMap((all) => all ?? [])
      .filter(({ internal, address }) => !internal && !address.startsWith("fe80:"))
      .map(({ address, family }) =>
        family === "IPv6" ? `[${address}]:${this.#input.port}` : `${address}:${this.#input.port}`,
      );
  }

  /** Listens while there is somebody to listen for, and keeps a line to every computer. */
  async follow(findable = this.#findable): Promise<void> {
    this.#findable = findable;
    const peers = this.#input.peers();
    for (const [id, line] of this.#lines)
      if (!peers.some((peer) => peer.id === id)) this.#end(id, line);
    if (peers.length > 0 || findable || this.#input.invites()) await this.#listen();
    else {
      this.#server?.close();
      this.#server = null;
    }
    for (const peer of peers) this.#reach(peer);
  }

  /** Ends every line to one computer now, as before another one takes its id. */
  cut(peerId: string): void {
    const line = this.#lines.get(peerId);
    if (line !== undefined) this.#end(peerId, line);
    this.#tried.delete(peerId);
  }

  answers(peerId: string): boolean {
    return this.#lines.get(peerId)?.out != null;
  }

  /** Where the computer that answers is, or null while it does not. */
  at(peerId: string): string | null {
    const line = this.#lines.get(peerId);
    return line === undefined || line.out === null ? null : line.at;
  }

  /** Where a computer that does not answer was tried, and what the system said to each. */
  failed(peerId: string): Line["failed"] {
    return this.#lines.get(peerId)?.failed ?? [];
  }

  /** Until this computer answers, or did not the first time it was called. */
  async tried(peerId: string): Promise<void> {
    await Promise.race([this.back(peerId), this.#tried.get(peerId)]);
  }

  /** Asks another computer. `Away` when it does not answer now. */
  async ask(
    peerId: string,
    method: string,
    path: string,
    body?: Parameters<typeof ask>[3],
  ): Promise<Told> {
    const out = this.#lines.get(peerId)?.out;
    const name = this.#input.peers().find(({ id }) => id === peerId)?.name;
    if (name === undefined) throw new Refused("This computer is no longer one of yours.");
    if (out == null) throw new Away(`${name} does not answer right now.`);
    return ask(out, method, path, body).catch((error: unknown) => {
      throw new Away(`${name} stopped answering.`, { cause: error });
    });
  }

  /** Until this computer answers. Ends at once when it does, or when it is one of ours no longer. */
  back(peerId: string): Promise<void> {
    return new Promise((resolve) => {
      const line = this.#lines.get(peerId);
      if (line === undefined || line.out !== null) return resolve();
      line.waiting.add(resolve);
    });
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#beat);
    this.#server?.close();
    for (const [id, line] of this.#lines) this.#end(id, line);
    // Whoever looks after the computers next is called by them again.
    for (const guest of this.#guests) guest.destroy();
  }

  #guest(socket: NodeTls.TLSSocket): NodeHttp2.ServerHttp2Session {
    const session = NodeHttp2.performServerHandshake(socket);
    this.#guests.add(session);
    session.on("error", () => {});
    session.once("close", () => this.#guests.delete(session));
    return session;
  }

  #listen(): Promise<void> {
    if (this.#server !== null || this.#closed) return Promise.resolve();
    const server = NodeTls.createServer(
      {
        ...TLS,
        ALPNProtocols: [ASK, ANSWER],
        pskCallback: (socket, identity) => {
          this.#names.set(socket, identity);
          if (identity === STRANGER) return this.#findable ? OPEN_KEY : null;
          if (identity.startsWith(INVITED)) {
            const line = this.#input.invitation(identity.slice(INVITED.length));
            return line === null ? null : Buffer.from(line, "hex");
          }
          const peer = this.#input.peers().find(({ id }) => id === identity);
          if (peer === undefined) return null;
          this.#met.set(socket, peer);
          return Buffer.from(peer.key, "hex");
        },
      },
      (socket) => {
        // Whatever breaks on it closes it, and the line is dialled again.
        socket.on("error", () => {});
        const name = this.#names.get(socket);
        if (name === STRANGER) {
          const session = this.#guest(socket);
          session.on("stream", (stream, headers) =>
            this.#input.stranger(asked(stream, headers), socket.remoteAddress ?? ""),
          );
          return;
        }
        if (name?.startsWith(INVITED) === true) {
          const id = name.slice(INVITED.length);
          const only = lineOnly(socket, id);
          const session = this.#guest(socket);
          const gone = new AbortController();
          beats(session);
          session.on("close", () => gone.abort());
          session.on("stream", (stream, headers) => {
            stream.on("error", () => {});
            this.#input.invited(id, asked(stream, headers), {
              address: socket.remoteAddress ?? "",
              only,
              gone: gone.signal,
            });
          });
          return;
        }
        const peer = this.#met.get(socket);
        if (peer === undefined) return void socket.destroy();
        if (socket.alpnProtocol === ASK) this.#serve(peer, socket);
        else this.#use(peer, socket);
      },
    );
    return new Promise((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === "EADDRINUSE"
            ? new Refused(`Another program on this computer uses port ${this.#input.port}.`)
            : error,
        ),
      );
      server.listen(this.#input.port, () => {
        this.#server = server;
        server.on("error", (error) => this.#input.fault("The line to your computers", error));
        resolve();
      });
    });
  }

  #line(id: string): Line {
    let line = this.#lines.get(id);
    if (line === undefined)
      this.#lines.set(
        id,
        (line = {
          out: null,
          outs: new Set(),
          in: new Set(),
          failed: [],
          at: "",
          wait: 0,
          timer: null,
          dialing: false,
          waiting: new Set(),
        }),
      );
    return line;
  }

  /** Dials what is missing. The other one does the same, and one of the two gets through. */
  #reach(peer: Peer): void {
    const line = this.#line(peer.id);
    if (line.dialing || line.timer !== null || this.#closed) return;
    const roles = [
      ...(line.out === null ? [ASK] : []),
      ...(line.in.size === 0 ? [ANSWER] : []),
    ] as const;
    if (roles.length === 0) return;
    line.dialing = true;
    const key = Buffer.from(peer.key, "hex");
    const failed: Array<{ readonly address: string; readonly code: string }> = [];
    const tries = roles.map((role) =>
      first(
        peer.addresses.map((address) => {
          const at = address.lastIndexOf(":");
          const host = address.slice(0, at).replace(/^\[|\]$/g, "");
          return dial({
            host,
            port: Number(address.slice(at + 1)),
            as: peer.as ?? this.#input.id,
            key,
            role,
          }).catch((error: NodeJS.ErrnoException) => {
            failed.push({ address, code: error.code ?? "" });
            throw error;
          });
        }),
      ).then((socket) => {
        socket.on("error", () => {});
        if (role === ASK) this.#use(peer, socket);
        else this.#serve(peer, socket);
      }),
    );
    const over = Promise.allSettled(tries).then((ends) => {
      line.dialing = false;
      line.failed = failed;
      if (ends.every(({ status }) => status === "fulfilled")) return void (line.wait = 0);
      this.#later(peer.id);
    });
    if (!this.#tried.has(peer.id)) this.#tried.set(peer.id, over);
  }

  #later(id: string): void {
    const line = this.#lines.get(id);
    if (line === undefined || line.timer !== null || line.dialing || this.#closed) return;
    line.wait = Math.min(Math.max(line.wait * 2, 500), AGAIN_MS);
    line.timer = setTimeout(() => {
      line.timer = null;
      const peer = this.#input.peers().find((one) => one.id === id);
      if (peer !== undefined) this.#reach(peer);
    }, line.wait);
    line.timer.unref();
  }

  /** Whether this is still the computer of its id. Its key shows it: another one may have come since. */
  #knows({ id, key }: Peer): boolean {
    return !this.#closed && this.#input.peers().some((one) => one.id === id && one.key === key);
  }

  #use(peer: Peer, socket: NodeTls.TLSSocket): void {
    if (!this.#knows(peer)) return void socket.destroy();
    const line = this.#line(peer.id);
    const session = asking(socket);
    // A line that has closed no longer says where it led.
    const at = socket.remoteAddress ?? "";
    line.outs.add(session);
    session.on("error", () => {});
    session.on("close", () => {
      line.outs.delete(session);
      if (line.out !== session) return;
      line.out = null;
      this.#input.changed(peer.id);
      this.#later(peer.id);
    });
    // It calls at every address at once and answers on one: only that one speaks.
    session.once("remoteSettings", () => {
      if (session.destroyed) return;
      const before = line.out;
      line.out = session;
      line.at = at;
      // One that is still being used ends once that is done.
      before?.close();
      for (const go of line.waiting) go();
      line.waiting.clear();
      if (before === null) this.#input.changed(peer.id);
    });
  }

  #serve(peer: Peer, socket: NodeTls.TLSSocket): void {
    if (!this.#knows(peer)) return void socket.destroy();
    const line = this.#line(peer.id);
    const session = NodeHttp2.performServerHandshake(socket, SETTINGS);
    session.setLocalWindowSize(ON_ITS_WAY);
    line.in.add(session);
    session.on("error", () => {});
    session.on("close", () => {
      line.in.delete(session);
      if (line.in.size === 0) this.#later(peer.id);
    });
    session.on("stream", (stream, headers) => {
      stream.on("error", () => {});
      const known = this.#input.peers().find(({ id }) => id === peer.id);
      if (known === undefined) return stream.close();
      this.#input.answer(known, asked(stream, headers));
    });
  }

  #end(id: string, line: Line): void {
    this.#lines.delete(id);
    if (line.timer !== null) clearTimeout(line.timer);
    for (const session of line.outs) session.destroy();
    for (const session of line.in) session.destroy();
    for (const go of line.waiting) go();
  }
}

/** How much went over a line in both ways. */
const moved = ({ socket }: NodeHttp2.Http2Session): number =>
  socket.bytesRead + socket.bytesWritten;

/** Lines that were asked whether somebody is there and have not answered yet. */
const waited = new WeakSet<NodeHttp2.Http2Session>();
/**
 * A line whose other end is gone without a word is closed, so it is dialled again. On a slow
 * network the question waits behind all that is on its way, and its answer comes late: as long as
 * anything still leaves or arrives, somebody is there.
 */
function beat(out: NodeHttp2.Http2Session): void {
  if (out.destroyed || waited.has(out)) return;
  waited.add(out);
  let before = 0;
  const look = setInterval(() => {
    const now = moved(out);
    if (now === before) out.destroy();
    before = now;
  }, BEAT_MS / 2);
  const over = () => (clearInterval(look), waited.delete(out));
  out.once("close", over);
  out.ping((error) => {
    out.off("close", over);
    over();
    if (error !== null) out.destroy();
  });
  before = moved(out);
}
/** The same for a line that belongs to no computer yet, for as long as it is open. */
export function beats(session: NodeHttp2.Http2Session): void {
  const timer = setInterval(() => beat(session), BEAT_MS);
  session.once("close", () => clearInterval(timer));
}

/** The first that gets through. The others are closed when they do too. */
async function first(tries: ReadonlyArray<Promise<NodeTls.TLSSocket>>): Promise<NodeTls.TLSSocket> {
  const one = await Promise.any(tries);
  for (const each of tries)
    each.then(
      (socket) => {
        if (socket !== one) socket.destroy();
      },
      () => {},
    );
  return one;
}

function asked(stream: NodeHttp2.ServerHttp2Stream, headers: NodeHttp2.IncomingHttpHeaders): Asked {
  const url = new URL(headers[":path"] ?? "/", "http://computer");
  return {
    method: headers[":method"] ?? "GET",
    path: url.pathname,
    query: url.searchParams,
    stream,
  };
}
