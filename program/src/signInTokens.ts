/**
 * Long-lived tokens the person made with an AI's own command and gave to this one computer. They
 * leave this file only for the program they were made for. What anybody else hears of one is since
 * when it is here and when it ends.
 */
import * as NodeFS from "node:fs";

import type { AgentKind } from "./model.ts";
import { Refused } from "./refused.ts";

interface Token {
  readonly text: string;
  readonly since: string;
  readonly endsAt: string;
}
interface Kept extends Partial<Record<AgentKind, Token>> {
  /** The other computer whose person signed in here from there, for each AI. */
  readonly by?: Partial<Record<AgentKind, string>>;
}
export interface TokenAbout {
  readonly since: string;
  readonly endsAt: string;
  readonly ending: boolean;
}
const DAY = 24 * 60 * 60_000;
/** The variable each program reads one from, how it begins, and how long one holds. */
const KINDS = {
  // code.claude.com/docs/en/authentication: a year, for a plan of the person.
  claude: { name: "CLAUDE_CODE_OAUTH_TOKEN", looks: /^sk-ant-oat\S{20,4000}$/, days: 365 },
  // learn.chatgpt.com/docs/enterprise/access-tokens: whoever makes one chooses when it ends.
  codex: { name: "CODEX_ACCESS_TOKEN", looks: /^\S{20,8000}$/, days: null },
} as const;
/** Said this long before one ends, so that there is time to make another. */
const AHEAD_DAYS = 14;

export const MADE_WITH: Record<AgentKind, string> = {
  claude: "claude setup-token",
  codex: "Access tokens in the admin console of a ChatGPT Business or Enterprise workspace",
};
/** Where the person ends one, which no program does for them. */
export const ENDED_AT: Record<AgentKind, string> = {
  claude: "claude.ai, Settings, Claude Code",
  codex: "chatgpt.com/admin/access-tokens",
};

export class SignInTokens {
  readonly #file: string;
  readonly #hold: (name: string, text: string | null) => void;
  #all: Kept;

  /** `hold` gives a token to the programs that are started from now on, or takes it from them. */
  constructor(file: string, hold: (name: string, text: string | null) => void) {
    this.#file = file;
    this.#hold = hold;
    this.#all = NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
    for (const kind of ["claude", "codex"] as const) {
      const one = this.#all[kind];
      if (one !== undefined) hold(KINDS[kind].name, one.text);
    }
  }

  about(kind: AgentKind): TokenAbout | null {
    const one = this.#all[kind];
    if (one === undefined) return null;
    const { since, endsAt } = one;
    return { since, endsAt, ending: Date.parse(endsAt) - Date.now() < AHEAD_DAYS * DAY };
  }

  /** Keeps one. No refusal here repeats what was given. */
  set(kind: AgentKind, given: string, endsAt: string | null): TokenAbout {
    const { name, looks, days } = KINDS[kind];
    const text = given.trim();
    if (!looks.test(text))
      throw new Refused(`That is no token of this kind. Make one with ${MADE_WITH[kind]}.`);
    const since = new Date();
    if (endsAt === null && days === null)
      throw new Refused("Say when it ends, as you chose it when you made it.");
    const ends = endsAt === null ? since.getTime() + days! * DAY : Date.parse(endsAt);
    if (Number.isNaN(ends) || ends <= since.getTime())
      throw new Refused("It has to end at a day to come.");
    this.#keep({
      ...this.#all,
      [kind]: { text, since: since.toISOString(), endsAt: new Date(ends).toISOString() },
    });
    this.#hold(name, text);
    return this.about(kind)!;
  }

  /** Forgets one. It still counts at its maker until it is ended there. */
  remove(kind: AgentKind): void {
    const { [kind]: _, ...rest } = this.#all;
    this.#keep(rest);
    this.#hold(KINDS[kind].name, null);
  }

  /** The computer this sign-in was made from, or null when it was made here or nobody knows. */
  madeBy(kind: AgentKind): string | null {
    return this.#all.by?.[kind] ?? null;
  }
  made(kind: AgentKind, by: string | null): void {
    if (this.madeBy(kind) === by) return;
    const { [kind]: _, ...rest } = this.#all.by ?? {};
    this.#keep({ ...this.#all, by: by === null ? rest : { ...rest, [kind]: by } });
  }

  #keep(all: Kept): void {
    const part = `${this.#file}.part`;
    NodeFS.writeFileSync(part, JSON.stringify(all), { mode: 0o600 });
    NodeFS.renameSync(part, this.#file);
    this.#all = all;
  }
}
