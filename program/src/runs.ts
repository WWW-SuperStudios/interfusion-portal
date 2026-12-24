/**
 * An agent started on another computer from Portal's own command: a task, a project folder of this
 * computer, and the branch its commits come home on. What it says is appended to a log here before
 * the other computer lets go of it, so nothing is lost when either one starts again.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { AgentEvent, AgentItem, AgentSession } from "./agents/agent.ts";
import { git } from "./git.ts";
import type { Home, ProjectHere } from "./home.ts";
import type { Access, Answer, Computer, Maker } from "./model.ts";
import { Refused } from "./refused.ts";

export interface Run {
  readonly id: string;
  readonly title: string;
  readonly place: string;
  readonly project: ProjectHere;
  readonly maker: Maker;
  readonly access: Access;
  readonly state: "starting" | "working" | "waiting" | "done" | "failed" | "stopped";
  /** Its copy there, and the branch that has its commits on both computers. */
  readonly folder: string | null;
  readonly branch: string | null;
  /** The agent's own name for the conversation. */
  readonly native: string | null;
  readonly at: string;
  readonly endedAt: string | null;
  /** Why it did not finish. */
  readonly why: string | null;
  /** What it asks before it goes on. */
  readonly asks: { readonly key: string; readonly prompt: string } | null;
  /** It was cut off once already and went on by itself. The next time a person decides. */
  readonly again?: true;
}
/** One line of what an agent did. `n` is its number on the computer it runs on. */
export interface Logged {
  readonly n: number;
  readonly at: string;
  readonly kind: "words" | "step" | "asks" | "ended";
  readonly text: string;
}
const OVER: ReadonlySet<Run["state"]> = new Set(["done", "failed", "stopped"]);
const AGENTS = { claude: "claudeAgent", codex: "codex" } as const;
// How many runs that are over the list still knows; their logs go with them.
const KEPT_RUNS = 200;
/** The place of work whose computer was removed. */
const NOWHERE = "";
const NOTHING = { servers: [], skillsOff: [], guesses: false } as const;
const now = () => new Date().toISOString();

interface Kept {
  readonly runs: ReadonlyArray<Run>;
  readonly putRun: (run: Run) => void;
  readonly dropRun: (id: string) => void;
}

/** Why a project folder may not go to a computer, or null when it may. */
export type MayGo = (one: {
  /** The top of the repository, without links in it. */
  readonly folder: string;
  /** The same of the checkout this one was made from, when it is a copy that Git made. */
  readonly made: string;
  readonly computer: Computer;
  /** Whether a person typed it, as far as a shell can tell. */
  readonly person: boolean;
}) => string | null;
/** Where nobody ticks projects one by one, the person's own command is what sends one. */
export const typedByPerson: MayGo = ({ computer, person }) =>
  person || computer.reach?.others !== false
    ? null
    : `${computer.name} gets only projects the person sends there themselves. Ask them to type this command.`;

export class Runs {
  readonly #home: Home;
  readonly #mayGo: MayGo;
  readonly #kept: Kept;
  readonly #folder: string;
  readonly #fault: (words: string, cause: unknown) => void;
  readonly #live = new Map<string, AgentSession>();
  readonly #listeners = new Set<(id: string) => void>();

  constructor(input: {
    readonly home: Home;
    readonly kept: Kept;
    /** Where the logs are. */
    readonly folder: string;
    readonly mayGo: MayGo;
    readonly fault: (words: string, cause: unknown) => void;
  }) {
    this.#mayGo = input.mayGo;
    this.#home = input.home;
    this.#kept = input.kept;
    this.#folder = input.folder;
    this.#fault = input.fault;
    input.home.knowsCopies((place) =>
      this.#kept.runs.flatMap((run) => {
        const { id, title, project, folder, branch } = run;
        if (run.place !== place || folder === null || branch === null) return [];
        return [{ place, chatId: id, title, project, folder, branch }];
      }),
    );
    // Another computer may have the id later, and gets nothing of this one's work.
    input.home.whenGone((place) => {
      for (const run of this.#kept.runs)
        if (run.place === place) this.#kept.putRun({ ...run, place: NOWHERE });
    });
    NodeFS.mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
  }

  /** Goes on hearing what still works there. Call it before the lines to the others open. */
  start(): void {
    for (const run of this.#kept.runs) {
      if (OVER.has(run.state)) continue;
      // It had not begun there, so nobody has to be asked.
      if (run.folder === null)
        this.#end(run.id, "failed", "This computer stopped before it began.");
      else this.#listen(run, this.#lastOf(run.id));
    }
  }

  /** What runs there goes on, and is heard again when somebody looks after it. */
  close(): void {
    for (const session of this.#live.values()) session.leave?.();
    this.#live.clear();
  }

  get all(): ReadonlyArray<Run> {
    return this.#kept.runs.toReversed();
  }

  /** By its id, the beginning of it, or its title. */
  find(name: string): Run {
    const words = name.toLowerCase();
    const found = this.all.filter(({ id }) => id.startsWith(name));
    const one =
      found.length === 1 ? found[0] : this.all.find((run) => run.title.toLowerCase() === words);
    if (one === undefined)
      throw new Refused(
        found.length > 1 ? `More than one run begins with ${name}.` : `There is no run ${name}.`,
      );
    return one;
  }

  /** Starts an agent on a project folder of this computer. `says` hears what is being got ready. */
  async begin(
    input: {
      readonly computer: string;
      readonly folder: string;
      readonly task: string;
      readonly agent: "claude" | "codex";
      readonly model?: string | undefined;
      readonly access?: Access | undefined;
      /** Whether the person named this project themselves, and no agent for them. */
      readonly person: boolean;
    },
    says: (words: string) => void,
  ): Promise<Run> {
    const there = this.#home.find(input.computer);
    const { computer, said } = there;
    const instanceId = AGENTS[input.agent];
    const no = this.#home.notNow(there, instanceId);
    if (no !== null) throw new Refused(`${computer.name} takes no work now: ${no}.`);
    const model =
      input.model ?? said?.host?.agents.find((one) => one.instanceId === instanceId)?.model ?? null;
    if (model === null)
      throw new Refused(
        `${computer.name} has not said which model it takes. Name one with --model.`,
      );
    const folder = await rootOf(input.folder);
    const closed = this.#mayGo({
      folder,
      made: await madeFrom(folder),
      computer,
      person: input.person,
    });
    if (closed !== null) throw new Refused(closed);
    const dirty = await git(folder, ["status", "--porcelain"]);
    if (dirty !== "")
      says(
        "What is not committed in this folder stays here: the agent begins with your last commit.",
      );
    const run: Run = {
      id: NodeCrypto.randomBytes(5).toString("hex"),
      title: input.task.replaceAll(/\s+/g, " ").trim().slice(0, 80),
      place: computer.id,
      project: { id: projectId(folder), folder },
      maker: { instanceId, model },
      access: input.access ?? computer.does!,
      state: "starting",
      folder: null,
      branch: null,
      native: null,
      at: now(),
      endedAt: null,
      why: null,
      asks: null,
    };
    this.#kept.putRun(run);
    this.#tidy();
    try {
      const copy = await this.#home.copy(
        run.place,
        run.id,
        run.project,
        { from: "HEAD", branch: null, fresh: false },
        run.title,
        null,
        says,
      );
      const ready = { ...run, ...copy, state: "working" } as const;
      this.#kept.putRun(ready);
      await this.#send(this.#listen(ready, null), ready, input.task);
      return ready;
    } catch (error) {
      this.#end(run.id, "failed", (error as Error).message);
      throw error;
    }
  }

  /** More words for a run: added to what it does now, or a new turn of one that is over. */
  async tell(name: string, text: string): Promise<void> {
    const run = this.find(name);
    if (run.place === NOWHERE)
      throw new Refused(
        `"${run.title}" ran on a computer you removed. What came home of it is on the branch ${run.branch}.`,
      );
    if (run.folder === null) throw new Refused("It has not begun there yet.");
    const next = { ...run, state: "working", endedAt: null, why: null } as const;
    const session = this.#live.get(run.id) ?? this.#listen(next, null);
    this.#kept.putRun(next);
    await this.#send(session, next, text);
  }

  async stop(name: string): Promise<void> {
    const run = this.find(name);
    const session = this.#live.get(run.id);
    if (session === undefined) throw new Refused(`"${run.title}" does not run any more.`);
    await session.stop();
  }

  /** The person's answer to what it asks before a step. */
  answer(name: string, yes: boolean, words: string | null): void {
    const run = this.find(name);
    const session = this.#live.get(run.id);
    if (run.asks === null || session === undefined)
      throw new Refused(`"${run.title}" asks nothing now.`);
    const answer: Answer = yes
      ? { kind: "yes", always: false }
      : { kind: "no", words, stop: false };
    session.answer(run.asks.key, answer);
    this.#kept.putRun({ ...run, state: "working", asks: null });
  }

  /** What it did so far, and what it does until it is over. */
  async *follow(name: string, gone: AbortSignal): AsyncGenerator<Logged> {
    const { id } = this.find(name);
    let at = 0;
    for (;;) {
      const next = Promise.withResolvers<void>();
      const heard = (one: string) => (one === id ? next.resolve() : undefined);
      this.#listeners.add(heard);
      gone.addEventListener("abort", () => next.resolve(), { once: true });
      const all = this.#log(id);
      yield* all.slice(at);
      at = all.length;
      const over = OVER.has(this.find(id).state);
      if (!over && !gone.aborted) await next.promise;
      this.#listeners.delete(heard);
      if (over || gone.aborted) return;
    }
  }

  async #send(session: AgentSession, { maker, access }: Run, text: string): Promise<void> {
    await session.send({ id: NodeCrypto.randomUUID(), text, images: [], maker, access });
  }

  /** `after`: hears one that runs there already. Null opens it anew. */
  #listen(run: Run, after: number | null): AgentSession {
    const { id, title, place, project, branch } = run;
    const session = this.#home.agentAt(
      { id, title, place },
      {
        folder: run.folder!,
        maker: run.maker,
        access: run.access,
        native: run.native,
        at: null,
        guide: "",
        given: NOTHING,
        heard: (event, n) => {
          try {
            this.#heard(id, event, n ?? 0);
          } catch (error) {
            this.#fault(`"${title}" could not be written down`, error);
          }
        },
      },
      after,
      () => this.#home.bringBranch({ place, chatId: id, title, branch: branch! }, project),
    );
    this.#live.set(id, session);
    return session;
  }

  #heard(id: string, event: AgentEvent, n: number): void {
    const run = this.find(id);
    const log = (kind: Logged["kind"], text: string) =>
      this.#append(id, { n, at: now(), kind, text });
    if (event.type === "session") this.#kept.putRun({ ...run, native: event.native });
    else if (event.type === "item") {
      const { body, state, key } = event;
      if ((body.kind === "approve" || body.kind === "ask") && state === "waiting") {
        const prompt =
          body.kind === "approve"
            ? [body.prompt, body.reason].filter(Boolean).join("\n")
            : body.questions.map(({ question }) => question).join("\n");
        this.#kept.putRun({ ...run, state: "waiting", asks: { key, prompt } });
        log("asks", prompt);
      } else if (state !== "working" && state !== "waiting") {
        const text = lineOf(body);
        if (text !== null) log(body.kind === "words" ? "words" : "step", text);
      }
    } else if (event.type === "ask-gone") {
      if (run.asks?.key === event.key) this.#kept.putRun({ ...run, state: "working", asks: null });
    } else if (event.type === "ended") {
      const { how } = event;
      const why = how === "failed" ? event.words : null;
      log(
        "ended",
        how === "done" ? `Done. Its commits are on ${run.branch}.` : (why ?? "Stopped."),
      );
      this.#end(id, how, why);
    } else if (event.type === "exit") {
      if (!OVER.has(run.state)) this.#end(id, "failed", event.words || "Its program ended.");
    } else if (event.type === "cut-off") this.#cutOff(run);
  }

  /** The other computer started again in the middle. It goes on by itself, once. */
  #cutOff(run: Run): void {
    this.#live.delete(run.id);
    if (OVER.has(run.state)) return;
    if (run.again === true || run.native === null) {
      const why = `${this.#home.nameOf(run.place)} started again in the middle of it. \`interfusion-portal tell ${run.id} "go on"\` goes on from there.`;
      return this.#end(run.id, "stopped", why);
    }
    const next = { ...run, again: true } as const;
    this.#kept.putRun(next);
    this.#send(
      this.#listen(next, null),
      next,
      "This computer started again and cut you off. Go on from where you were.",
    ).catch((error: unknown) => this.#end(run.id, "failed", (error as Error).message));
  }

  #end(id: string, state: "done" | "failed" | "stopped", why: string | null): void {
    this.#kept.putRun({ ...this.find(id), state, why, endedAt: now(), asks: null });
    this.#live.get(id)?.close();
    this.#live.delete(id);
    for (const heard of this.#listeners) heard(id);
  }

  #file(id: string): string {
    return NodePath.join(this.#folder, `${id}.jsonl`);
  }
  #append(id: string, one: Logged): void {
    NodeFS.appendFileSync(this.#file(id), `${JSON.stringify(one)}\n`, { mode: 0o600 });
    for (const heard of this.#listeners) heard(id);
  }
  #log(id: string): ReadonlyArray<Logged> {
    if (!NodeFS.existsSync(this.#file(id))) return [];
    const lines = NodeFS.readFileSync(this.#file(id), "utf8").split("\n");
    return lines.flatMap((line) => (line === "" ? [] : [JSON.parse(line) as Logged]));
  }
  #lastOf(id: string): number {
    return this.#log(id).at(-1)?.n ?? 0;
  }

  #tidy(): void {
    const over = this.#kept.runs.filter(({ state }) => OVER.has(state));
    for (const { id } of over.slice(0, -KEPT_RUNS)) {
      this.#kept.dropRun(id);
      NodeFS.rmSync(this.#file(id), { force: true });
    }
  }
}

/** A step in one line, or null for one that says nothing by itself. */
function lineOf(body: AgentItem): string | null {
  switch (body.kind) {
    case "words":
      return body.text;
    case "command":
      return `$ ${body.command}${body.exit === null || body.exit === 0 ? "" : ` (ended with ${body.exit})`}`;
    case "edit":
      return body.files
        .map(({ path, added, removed }) => `${path} +${added} -${removed}`)
        .join("\n");
    case "web":
      return `Looked up: ${body.queries.join(", ")}`;
    case "tool":
      return body.name;
    case "helper":
      return `Helper: ${body.title ?? body.prompt.slice(0, 80)}`;
    case "notice":
    case "error":
      return body.text;
    default:
      return null;
  }
}

/** The project a folder belongs to: the top of its repository. */
async function rootOf(folder: string): Promise<string> {
  const said = await git(folder, ["rev-parse", "--show-toplevel"], { fine: [0, 128] });
  if (said.trim() === "")
    throw new Refused(`${folder} is in no Git repository, so its commits could not travel.`);
  const head = await git(folder, ["rev-parse", "--verify", "--quiet", "HEAD"], { fine: [0, 1] });
  if (head.trim() === "") throw new Refused(`${said.trim()} has no commit yet. Make one first.`);
  return NodeFSP.realpath(said.trim());
}
/** The checkout whose repository this one shares. */
async function madeFrom(folder: string): Promise<string> {
  const said = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return NodeFSP.realpath(NodePath.dirname(said.trim()));
}
/** The same folder is the same project there each time. */
const projectId = (folder: string) =>
  `folder-${NodeCrypto.createHash("sha256").update(folder).digest("hex").slice(0, 20)}`;
