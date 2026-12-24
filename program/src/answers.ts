/**
 * What another computer answers, read field by field. A helper may be somebody else's, and whoever
 * administers it decides what it says: only what is named here is taken from it, and only in the
 * shape it has to have. Anything else is left out, and an answer that does not fit is refused.
 */
import { PortalSpace, PortalTimes, ReadyCheckKind, WorkHours } from "../lib/contracts/portal.ts";
import { PORTAL_SETUP_STEPS } from "../lib/contracts/portalSteps.ts";
import * as Schema from "effect/Schema";

import type { Said, SigningThere } from "./computers.ts";
import type { CopyState } from "./copies.ts";
import type { Numbered } from "./hosting.ts";
import { type Check, withRun } from "./ready.ts";
import { Refused } from "./refused.ts";
import { linkOf } from "./signing.ts";
import type { Changed, Moved, StatesAsk } from "./states.ts";
import { UNSEEN } from "./visible.ts";

const text = Schema.String;
const amount = Schema.Finite;
const maybe = Schema.NullOr(text);
const commit = text.check(Schema.isPattern(/^[0-9a-f]{40,64}$/, { expected: "a commit" }));
const address = text.check(
  Schema.isPattern(/^(\[[0-9a-fA-F:.]+\]|[\w.-]+):\d{1,5}$/, { expected: "an address" }),
);
// A host name has 253 characters at most.
const LONGEST_NAME = 253;
/** Shown in lists, menus and a terminal. */
const shortName = text.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(LONGEST_NAME),
  Schema.makeFilter((one: string) => !UNSEEN.test(one) || "a name without hidden characters"),
);
/** A sentence from another computer, shown to the person at home. */
// The longest sentence of ours is a tenth of it; without one, one message could fill the screen.
const LONGEST = 2_000;
const sentence = text.check(Schema.isMaxLength(LONGEST));

/** Reads one kind of answer. `who` is the computer as the person knows it. */
const reads = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownSync(schema);
  return (who: string, said: unknown): A => {
    try {
      return decode(said);
    } catch (error) {
      if (!Schema.isSchemaError(error)) throw error;
      throw new Refused(
        `${who} answered something that does not fit, so it was not used: ${error.message}`,
      );
    }
  };
};

/**
 * What a computer calls itself. It chooses that, so it is only ever a UUID as we make them, in one
 * spelling: nothing that is also a name, or a word such as `here`, gets in as an id.
 */
const computerId = text.check(
  Schema.isPattern(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, { expected: "a computer's id" }),
);
const Hello = Schema.Struct({
  id: computerId,
  name: shortName,
  platform: text.check(Schema.isPattern(/^[\w -]{1,40}$/, { expected: "a system" })),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
});

const readRefused = reads(Schema.Struct({ refused: text }));
/** Why a computer did not do what it was asked. */
export const refusedIn = (who: string, said: unknown): Refused =>
  new Refused(readRefused(who, said).refused.slice(0, LONGEST));

// Computers that are not known yet.

export const helloIn = reads(Hello);
const access = Schema.Literals(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const space = Schema.Literals(["sealed", "whole"]);
/** What one says that comes with an invitation, and how far its setup is. */
export const guestIn = reads(
  Schema.Struct({
    secret: text,
    from: Hello,
    space,
    steps: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          step: Schema.Literals(PORTAL_SETUP_STEPS),
          state: Schema.Literals(["waits", "works", "done", "stopped"]),
          words: sentence,
        }),
      ).check(Schema.isMaxLength(PORTAL_SETUP_STEPS.length)),
    ),
    // Never a command: home would show it to the person as one to paste.
    fault: Schema.optionalKey(Schema.Struct({ words: sentence, next: sentence })),
  }),
);
const forGit = shortName.check(Schema.isPattern(/^[^-]/, { expected: "a name" }));
/** What home says to a computer that tells it how far its setup is. */
export const heardIn = reads(
  Schema.Struct({ home: Hello, asks: Schema.Boolean, added: Schema.Boolean }),
);
/** What home gives to a computer that it added. */
export const welcomeIn = reads(
  Schema.Struct({
    from: Hello,
    key: text.check(Schema.isPattern(/^[0-9a-f]{64}$/, { expected: "a key" })),
    gives: Schema.Struct({ space, access, hours: Schema.NullOr(WorkHours) }),
    git: Schema.optionalKey(Schema.Struct({ name: forGit, email: forGit })),
  }),
);
/** The three words of two computers that agree on six digits. */
export const joinIn = reads(Schema.Struct({ from: Hello, open: text }));
export const secondIn = reads(
  Schema.Struct({ id: text, second: Schema.optionalKey(text), was: Schema.optionalKey(text) }),
);
export const hostIn = reads(Schema.Struct({ from: Hello, open: text, promise: text, access }));
export const firstIn = reads(Schema.Struct({ first: text, was: Schema.optionalKey(text) }));

// Computers that work for this one.

const step = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("open"), url: text, paste: Schema.Boolean }),
    Schema.Struct({ kind: Schema.Literal("code"), url: text, code: text }),
    Schema.Struct({ kind: Schema.Literal("key") }),
  ]),
);
const signing = Schema.Struct({
  kind: Schema.Literals(["claude", "codex"]),
  version: maybe,
  signIn: Schema.Struct({
    id: maybe,
    phase: Schema.Literals([
      "idle",
      "starting",
      "waiting",
      "verifying",
      "succeeded",
      "failed",
      "cancelled",
    ]),
    step,
    words: maybe,
  }),
  install: Schema.Struct({
    id: maybe,
    phase: Schema.Literals(["idle", "working", "checking", "succeeded", "failed", "cancelled"]),
    words: maybe,
  }),
  token: Schema.NullOr(Schema.Struct({ since: text, endsAt: text, ending: Schema.Boolean })),
  yours: Schema.Boolean,
});
/**
 * The person signs in at the page a helper names, with the account they have here. So it has to be
 * their AI maker's own, whatever that computer says; any other one is shown as what it is.
 */
const atMakers = (who: string, said: SigningThere): SigningThere => {
  const { signIn, kind } = said;
  if (signIn.step === null || signIn.step.kind === "key") return said;
  const url = linkOf(kind, signIn.step.url);
  if (url !== null) return { ...said, signIn: { ...signIn, step: { ...signIn.step, url } } };
  const words = `${who} named a page that does not belong to the maker of ${kind === "claude" ? "Claude" : "Codex"}, so it is not shown. Do not sign in on that computer before you know why.`;
  return { ...said, signIn: { ...signIn, phase: "failed", step: null, words } };
};
const readSigning = reads(signing);
export const signingIn = (who: string, said: unknown): SigningThere =>
  atMakers(who, readSigning(who, said));

const readAbout: (who: string, said: unknown) => Said = reads(
  Schema.Struct({
    hello: Hello,
    version: text,
    commit: maybe,
    program: Schema.optionalKey(Schema.Struct({ id: text, failed: maybe, yours: Schema.Boolean })),
    speaks: Schema.optionalKey(Schema.Int),
    addresses: Schema.Array(address),
    host: Schema.NullOr(
      Schema.Struct({
        files: text,
        agents: Schema.Array(
          Schema.Struct({
            instanceId: text,
            ready: Schema.Boolean,
            why: maybe,
            mb: Schema.NullOr(amount),
            model: Schema.optionalKey(maybe),
            signing: Schema.optionalKey(signing),
          }),
        ),
        working: amount,
        load: amount,
        cores: amount,
        freeMb: amount,
        totalMb: amount,
        diskFreeMb: amount,
        busy: Schema.Array(amount),
        jobs: Schema.Array(
          Schema.Struct({
            id: text,
            kind: text,
            title: text,
            since: text,
            waiting: Schema.Boolean,
          }),
        ),
        times: Schema.optionalKey(PortalTimes),
        space: Schema.optionalKey(PortalSpace),
        unwatched: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
);

/** What a computer says about itself. */
export const aboutIn = (who: string, line: unknown): Said => {
  const said = readAbout(who, line);
  if (said.host === null) return said;
  const agents = said.host.agents.map((one) =>
    one.signing === undefined ? one : { ...one, signing: atMakers(who, one.signing) },
  );
  return { ...said, host: { ...said.host, agents } };
};

/** Where a copy was made there. Whether its branch may come home is judged by whoever asked. */
export const copyIn = reads(
  Schema.Struct({
    folder: text.check(
      Schema.isPattern(/^(\/|[A-Za-z]:[\\/]).*[\\/]copies[\\/][^\\/]+[\\/][^\\/]+$/, {
        expected: "a copy of a project",
      }),
      // No step up or in place: what it leads to is what it says.
      Schema.makeFilter(
        (path: string) => !/(^|[\\/])\.\.?([\\/]|$)/.test(path) || "a path without steps up",
      ),
    ),
    branch: text,
  }),
);
export const tipsIn = reads(Schema.Struct({ has: Schema.Boolean, tips: Schema.Array(commit) }));
export const sameIn = reads(Schema.Struct({ same: commit }));
/** One line of what a command says, or its end. */
export const lineIn = reads(
  Schema.Struct({
    said: Schema.optionalKey(text),
    exit: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  }),
);
export const fileIn = reads(Schema.Struct({ path: text, bytes: Schema.Int }));
const files = Schema.Array(text);
export const stateIn: (who: string, said: unknown) => { readonly state: CopyState | null } = reads(
  Schema.Struct({
    state: Schema.NullOr(
      Schema.Struct({
        head: commit,
        branch: maybe,
        unchanged: Schema.Boolean,
        locked: Schema.Boolean,
        edited: files,
        added: files,
        ignored: files,
      }),
    ),
  }),
);
export const freedIn = reads(Schema.Struct({ freed: Schema.NullOr(amount) }));
const readChecks = reads(
  Schema.Array(
    Schema.Struct({
      kind: ReadyCheckKind,
      name: sentence,
      ok: Schema.Boolean,
      fix: Schema.optionalKey(sentence),
    }),
  ),
);
/** Never a command of theirs: home says it itself. */
export const checksIn = (who: string, said: unknown): ReadonlyArray<Check> =>
  readChecks(who, said).map(withRun);
export const timesIn = reads(PortalTimes);
export const spaceIn = reads(PortalSpace);

const answer = <A, I>(schema: Schema.Codec<A, I>) => reads(Schema.Struct({ answer: schema }));
const moved: (who: string, said: unknown) => { readonly answer: Moved } = answer(
  Schema.Struct({ was: commit, now: commit }),
);
const changed: (who: string, said: unknown) => { readonly answer: Changed } = answer(
  Schema.Struct({
    count: amount,
    added: amount,
    removed: amount,
    first: Schema.Array(Schema.Struct({ path: text, added: amount, removed: amount })),
  }),
);
const patch = answer(Schema.Struct({ patch: text, cut: Schema.Boolean }));
const taken = answer(Schema.NullOr(commit));
/** How the files of a folder there stood, by what was asked. */
export const statesIn = (what: StatesAsk["what"], who: string, said: unknown): unknown =>
  ({ take: taken, put: moved, changed, patch })[what](who, said).answer;

const endReason = Schema.Literals([
  "person",
  "restart",
  "limit",
  "signed-out",
  "renewing",
  "no-internet",
  "agent-ended",
  "refused",
  "unknown",
]);
const item = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("words"), text, last: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("thought"), text }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    command: text,
    title: maybe,
    output: text,
    exit: Schema.NullOr(amount),
  }),
  Schema.Struct({
    kind: Schema.Literal("edit"),
    files: Schema.Array(
      Schema.Struct({
        path: text,
        change: Schema.Literals(["add", "delete", "update"]),
        from: Schema.optionalKey(text),
        diff: Schema.optionalKey(text),
        added: amount,
        removed: amount,
      }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("find"), pattern: text, files }),
  Schema.Struct({
    kind: Schema.Literal("web"),
    queries: files,
    results: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          title: Schema.optionalKey(text),
          url: Schema.optionalKey(text),
          snippet: Schema.optionalKey(text),
        }),
      ),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("todo"),
    steps: Schema.Array(
      Schema.Struct({ text, state: Schema.Literals(["pending", "working", "done"]) }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    name: text,
    input: Schema.Unknown,
    output: text,
  }),
  // Never with a `worker`: which chat works for which is home's to say.
  Schema.Struct({
    kind: Schema.Literal("helper"),
    prompt: text,
    title: maybe,
    result: maybe,
  }),
  Schema.Struct({
    kind: Schema.Literal("approve"),
    what: Schema.Literals(["command", "edit", "other"]),
    prompt: text,
    reason: maybe,
    single: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("ask"),
    questions: Schema.Array(
      Schema.Struct({
        id: text,
        header: text,
        question: text,
        many: Schema.Boolean,
        options: Schema.Array(Schema.Struct({ label: text, description: text })),
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("notice"),
    text,
    level: Schema.Literals(["info", "warning"]),
    signIn: Schema.optionalKey(Schema.Struct({ tool: text, asked: Schema.Boolean })),
  }),
  Schema.Struct({ kind: Schema.Literal("error"), text, reason: endReason }),
  Schema.Struct({ kind: Schema.Literal("compacted") }),
]);

const event = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session"), native: text }),
  Schema.Struct({ type: Schema.Literal("began") }),
  Schema.Struct({
    type: Schema.Literal("item"),
    key: text,
    under: maybe,
    state: Schema.Literals(["working", "waiting", "done", "failed", "stopped"]),
    body: item,
  }),
  Schema.Struct({
    type: Schema.Literal("more"),
    key: text,
    under: maybe,
    kind: Schema.Literals(["words", "thought", "output"]),
    text,
  }),
  Schema.Struct({
    type: Schema.Literal("jobs"),
    jobs: Schema.Array(
      Schema.Struct({
        id: text,
        kind: Schema.Literals(["command", "helper", "other"]),
        about: text,
      }),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("ask-gone"), key: text }),
  Schema.Struct({
    type: Schema.Literal("ended"),
    how: Schema.Literals(["done", "stopped", "failed"]),
    reason: endReason,
    words: text,
    at: maybe,
  }),
  Schema.Struct({ type: Schema.Literal("exit"), words: text }),
  Schema.Struct({
    type: Schema.Literal("limits"),
    said: Schema.Struct({
      windows: Schema.Array(
        Schema.Struct({
          id: text,
          kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
          label: text,
          usedPercent: amount,
          resetsAt: Schema.optionalKey(text),
          windowDurationMins: Schema.optionalKey(amount),
        }),
      ),
      until: maybe,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("used"),
    model: text,
    tokens: Schema.Struct({
      fresh: amount,
      cached: amount,
      written: amount,
      hour: amount,
      output: amount,
    }),
  }),
  Schema.Struct({ type: Schema.Literal("full"), used: amount, window: Schema.NullOr(amount) }),
  Schema.Struct({ type: Schema.Literal("guess"), words: text }),
  Schema.Struct({
    type: Schema.Literal("spent"),
    seconds: amount,
    peakMb: Schema.optionalKey(amount),
    writtenMb: Schema.optionalKey(amount),
  }),
  Schema.Struct({ type: Schema.Literal("queued"), waits: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("cut-off") }),
]);
/** What an agent there did: the words of a chat, never what somebody else said or decided. */
export const eventIn: (who: string, said: unknown) => Numbered = reads(
  Schema.Struct({ n: Schema.Int, event }),
);
