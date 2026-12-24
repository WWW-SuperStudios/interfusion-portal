/**
 * Who may talk to the core. There is one key, in a file only its owner can read. A token is a
 * signature by that key with an end date, so there is no list of sessions to keep or clean up.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

/**
 * `door`: proves the caller can read the key file. `use`: every request. `socket`: one connection.
 * `look`: the hidden window of a look, for reading alone.
 */
export type TokenKind = "door" | "use" | "socket" | "look";

const LASTS_MS: Record<TokenKind, number> = {
  door: 60_000,
  use: 30 * 24 * 60 * 60_000,
  socket: 60_000,
  look: 12 * 60 * 60_000,
};

export const same = (a: string, b: string) => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
};

export class Keys {
  readonly #key: string;
  readonly #also: (credential: string) => boolean;

  /** `also`: another credential that lets somebody of this computer in, such as the desktop app's. */
  constructor(file: string, also: (credential: string) => boolean = () => false) {
    try {
      NodeFS.writeFileSync(file, NodeCrypto.randomBytes(32).toString("hex"), {
        mode: 0o600,
        flag: "wx",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if ((NodeFS.statSync(file).mode & 0o077) !== 0)
      throw new Error(`Others on this computer can read ${file}. Make it readable by you alone.`);
    this.#key = NodeFS.readFileSync(file, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(this.#key)) throw new Error(`${file} does not hold a key.`);
    this.#also = also;
  }

  make(kind: TokenKind): { readonly token: string; readonly ends: number } {
    const ends = Date.now() + LASTS_MS[kind];
    return { token: `${kind}.${ends}.${this.#sign(`${kind}.${ends}`)}`, ends };
  }

  /** When this token ends, or null for one that is not ours, not of this kind, or over. */
  check(kind: TokenKind, token: string): number | null {
    const [said, ends, signature] = token.split(".");
    if (said !== kind || ends === undefined || signature === undefined) return null;
    if (!same(signature, this.#sign(`${kind}.${ends}`)) || Number(ends) < Date.now()) return null;
    return Number(ends);
  }

  /** A link anyone may open until it ends, for this one thing. */
  seal(words: string, lastsMs: number): { readonly token: string; readonly ends: number } {
    const ends = Date.now() + lastsMs;
    const said = `${Buffer.from(words).toString("base64url")}.${ends}`;
    return { token: `${said}.${this.#sign(`seal.${said}`)}`, ends };
  }

  /** What was sealed, or null for a link that is not ours or over. */
  unseal(token: string): string | null {
    const [words, ends, signature] = token.split(".");
    if (words === undefined || ends === undefined || signature === undefined) return null;
    if (!same(signature, this.#sign(`seal.${words}.${ends}`)) || Number(ends) < Date.now())
      return null;
    return Buffer.from(words, "base64url").toString("utf8");
  }

  /** What the agent of one chat shows with each call. It names the chat, and opens nothing else. */
  forChat(chatId: string): string {
    return this.seal(`chat ${chatId}`, LASTS_MS.use).token;
  }

  /** The chat whose agent this is, or null. */
  chatOf(token: string): string | null {
    const said = this.unseal(token);
    return said?.startsWith("chat ") === true ? said.slice(5) : null;
  }

  /** Whether this is what somebody on this computer signs in with. */
  opens(credential: string): boolean {
    if (this.check("door", credential) !== null) return true;
    return this.#also(credential);
  }

  #sign(words: string): string {
    return NodeCrypto.createHmac("sha256", this.#key).update(words).digest("base64url");
  }
}
