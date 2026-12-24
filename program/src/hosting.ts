/**
 * Work from another computer of the person, done here. Only the agent's program and its copy of
 * the project live here; the chat, its task and its time stay at home. What the agent does is
 * numbered and kept until home has it, so a line that breaks loses and repeats nothing.
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { AgentEvent, AgentSession, Given, StartInput } from "./agents/agent.ts";
import { startClaude } from "./agents/claude.ts";
import { startCodex } from "./agents/codex.ts";
import type { Attachments } from "./attachments.ts";
import { type CopyState, dropCopy, lookAtCopy, makeCopy, setUp } from "./copies.ts";
import type { Agent } from "./model.ts";
import { git, originOf, withoutKeys } from "./git.ts";
import type { Keys } from "./keys.ts";
import { answerJson, type Asked, json, whole } from "./link.ts";
import type { Machine } from "./machine.ts";
import type { Access, Answer, Copy } from "./model.ts";
import { commitsHere, keptAt, pack, through, tips, unpack } from "./moving.ts";
import type { Rooms } from "./rooms.ts";
import { Refused } from "./refused.ts";
import { answerStates, type StatesAsk } from "./states.ts";

/** From the least to the most that work may do. */
const MORE: ReadonlyArray<Access> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const NAMED: Record<Access, string> = {
  "approval-required": "ask first",
  "auto-accept-edits": "edit files",
  auto: "work by itself",
  "full-access": "do everything",
};

export type OpenAgent = Pick<StartInput, "folder" | "maker" | "access" | "native" | "at"> & {
  readonly chat: string;
  readonly title: string;
  /** What Interfusion adds to it, as home's switches say. */
  readonly guide: string;
  readonly given: Given;
};
export type AgentCall = { readonly chat: string; readonly id: string } & (
  | { readonly do: "send"; readonly send: Parameters<AgentSession["send"]>[0] }
  | { readonly do: "stop" }
  | { readonly do: "answer"; readonly key: string; readonly answer: Answer }
  /** Home has everything up to here for good. */
  | { readonly do: "have"; readonly n: number }
  | { readonly do: "close" }
);
export interface Numbered {
  readonly n: number;
  readonly event: AgentEvent;
}
export interface MakeCopy {
  readonly project: string;
  readonly title: string;
  readonly chat: string;
  readonly commit: string;
  readonly branch: Copy["branch"];
  readonly about: string;
  /** Where it was before it was cleaned up. */
  readonly again: string | null;
  /** Where the project comes from, so the agent finds the same remote there. */
  readonly remote: string | null;
}

/** Home is asleep, perhaps for days. What was committed is on disk, and the agent can say the rest again. */
// An hour of a computer's memory for not asking the agent once more.
const UNHEARD_MS = 60 * 60_000;

interface Hosted {
  readonly home: string;
  readonly title: string;
  readonly at: string;
  /** It works on something now, and does not only rest between two answers. */
  works: boolean;
  /** When it last came to an end, for how long that is kept for home. */
  endedAt: number;
  readonly session: AgentSession;
  /** What home does not have yet, the oldest first. */
  log: Array<{ n: number; event: AgentEvent }>;
  n: number;
  /** Up to here it was sent, so nothing may be added to it any more. */
  sent: number;
  /** What was asked, by its id, and how it goes. */
  readonly did: Map<string, Promise<void>>;
  wake: () => void;
  /** Says that its program is gone. */
  gone: () => void;
}

export class Hosting {
  readonly #roots: readonly [string, ...ReadonlyArray<string>];
  readonly #agents: () => ReadonlyArray<Agent>;
  /** The folders of this computer's own projects. */
  readonly #own: () => ReadonlyArray<string>;
  readonly #attachments: Attachments;
  readonly #machine: Machine;
  readonly #rooms: Rooms;
  readonly #keys: Keys;
  readonly #tools: { readonly url: string };
  readonly #changed: () => void;
  /** An agent here answered, or was refused because nobody is signed in to it any more. */
  readonly #answered: (instanceId: string, signedOut: boolean) => void;
  /** Why whoever owns this computer lets nothing new begin now. */
  readonly #closed: () => string | null;
  readonly #chats = new Map<string, Hosted>();

  constructor(input: {
    /** Where projects of other computers and copies of them are. New ones go to the first. */
    readonly roots: readonly [string, ...ReadonlyArray<string>];
    readonly agents: () => ReadonlyArray<Agent>;
    readonly own: () => ReadonlyArray<string>;
    readonly attachments: Attachments;
    readonly machine: Machine;
    readonly rooms: Rooms;
    readonly keys: Keys;
    readonly tools: { readonly url: string };
    readonly changed: () => void;
    readonly answered: (instanceId: string, signedOut: boolean) => void;
    readonly closed: () => string | null;
  }) {
    this.#closed = input.closed;
    this.#roots = input.roots;
    this.#agents = input.agents;
    this.#own = input.own;
    this.#attachments = input.attachments;
    this.#machine = input.machine;
    this.#rooms = input.rooms;
    input.machine.spent((chatId, spent) => {
      const one = this.#chats.get(chatId);
      if (one !== undefined) this.#heard(one, { type: "spent", ...spent });
    });
    input.machine.queued((chatId, waits) => {
      const one = this.#chats.get(chatId);
      if (one !== undefined) this.#heard(one, { type: "queued", waits });
    });
    this.#keys = input.keys;
    this.#tools = input.tools;
    this.#changed = input.changed;
    this.#answered = input.answered;
  }

  /** The computer a chat belongs to whose agent runs here, or null. */
  homeOf(chatId: string): string | null {
    return this.#chats.get(chatId)?.home ?? null;
  }

  /** How many agents of that computer run here now. */
  of(home: string): number {
    return [...this.#chats.values()].filter((one) => one.home === home).length;
  }

  /** What works here for the other computers, the first one first. */
  get all(): ReadonlyArray<Pick<Hosted, "home" | "title" | "at"> & { readonly chat: string }> {
    return [...this.#chats].flatMap(([chat, { home, title, at, works }]) =>
      works ? [{ chat, home, title, at }] : [],
    );
  }

  /** Whether home still has to hear how something ended. It is not waited for for ever. */
  get unheard(): boolean {
    return [...this.#chats.values()].some(
      ({ works, log, endedAt }) => !works && log.length > 0 && Date.now() - endedAt < UNHEARD_MS,
    );
  }

  /** Stops all that works here for one computer. It hears that like a stop at home. */
  stopAll(home: string): void {
    for (const one of this.#chats.values())
      if (one.home === home && one.works) void one.session.stop();
  }

  /** The person at this computer stops one of them. Its home hears it like a stop there. */
  async stop(chat: string): Promise<void> {
    await this.#chats.get(chat)?.session.stop();
  }

  /** Answers what another computer asks of its work here. `may` is what the person allowed it. */
  async answer(home: string, may: Access, asked: Asked): Promise<boolean> {
    const { method, path, query, stream } = asked;
    const say = (body: unknown = {}) => (answerJson(asked, body), true);
    const project = () => this.#project(home, query.get("project") ?? "", query.get("title") ?? "");
    switch (`${method} ${path}`) {
      case "POST /agent/open":
        this.#open(home, may, await json<OpenAgent>(stream));
        return say();
      case "POST /agent":
        await this.#do(home, await json<AgentCall>(stream));
        return say();
      case "POST /agent/keep": {
        const kept = new Set(await json<ReadonlyArray<string>>(stream));
        for (const [chat, one] of this.#chats)
          if (one.home === home && !kept.has(chat)) this.#close(chat);
        return say();
      }
      case "GET /agent/events":
        await this.#events(home, query.get("chat") ?? "", Number(query.get("after")), asked);
        return true;
      case "PUT /file":
        this.#attachments.take(query.get("id") ?? "", await whole(stream));
        return say();
      case "GET /git": {
        const folder = await project();
        const none = (await tips(folder)).length === 0;
        if (none) await this.#fromHere(folder, query.get("remote") ?? "");
        const has = await commitsHere(folder, [query.get("commit") ?? ""]);
        return say({ has: has.length > 0, tips: await tips(folder) });
      }
      case "PUT /git": {
        const ref = keptAt(query.get("chat") ?? "");
        const folder = await project();
        await through(this.#moving, (file) => unpack(folder, stream, file, `+${ref}:${ref}`));
        return say();
      }
      case "POST /git/branch": {
        const had = await json<ReadonlyArray<string>>(stream);
        const folder = await project();
        const ref = `refs/heads/${query.get("branch") ?? ""}`;
        await through(this.#moving, async (file) => {
          const more = await pack(folder, ref, had, file);
          // Home has the commit, but may not know yet that this branch stands on it.
          if (!more) return void say({ same: (await git(folder, ["rev-parse", ref])).trim() });
          stream.respond({ ":status": 200, "content-type": "application/x-git-bundle" });
          const { promise, resolve } = Promise.withResolvers<void>();
          stream.once("close", resolve);
          NodeFS.createReadStream(file)
            .on("error", (error) => stream.destroy(error))
            .pipe(stream);
          await promise;
        });
        return true;
      }
      case "POST /copy": {
        const one = await json<MakeCopy>(stream);
        return say(await this.#copy(home, one));
      }
      case "POST /copy/look": {
        const { folder } = await json<{ folder: string }>(stream);
        // A space that was made anew has none of the copies the one before had.
        const none = !NodeFS.existsSync(this.#copiesOf(home));
        return say({ state: none ? null : await lookAtCopy(this.#copyOf(home, folder)) });
      }
      case "POST /copy/drop": {
        const { folder, seen } = await json<{ folder: string; seen: CopyState }>(stream);
        const own = this.#copyOf(home, folder);
        return say({ freed: await dropCopy(own, seen, () => !this.#machine.worksIn(own)) });
      }
      case "POST /states": {
        const ask = await json<StatesAsk>(stream);
        return say({
          answer: await answerStates({ ...ask, folder: this.#copyOf(home, ask.folder) }),
        });
      }
      case "POST /setup":
        await this.#setUp(home, await json<{ command: string; folder: string }>(stream), asked);
        return true;
      default:
        return false;
    }
  }

  /** Ends what runs here for a computer that is one of the person's no longer. */
  end(home: string): void {
    for (const [chat, one] of this.#chats) if (one.home === home) this.#close(chat);
  }

  close(): void {
    for (const chat of this.#chats.keys()) this.#close(chat);
  }

  get #moving(): string {
    return NodePath.join(this.#roots[0], "moving");
  }

  #within(home: string): string {
    // Portal alone and Interfusion have a folder each; what one of them made stays where it is.
    const all = this.#roots.map((root) => NodePath.join(root, safe(home)));
    return all.find((folder) => NodeFS.existsSync(folder)) ?? all[0]!;
  }

  /** The repository a project of that computer has here. It starts empty. */
  async #project(home: string, id: string, title: string): Promise<string> {
    const under = NodePath.join(this.#within(home), safe(id));
    await NodeFSP.mkdir(under, { recursive: true, mode: 0o700 });
    // Named once: a project that is renamed at home keeps its copies here.
    const had = (await NodeFSP.readdir(under, { withFileTypes: true })).find((one) =>
      one.isDirectory(),
    );
    if (had !== undefined) return NodePath.join(under, had.name);
    const folder = NodePath.join(
      under,
      title
        .replaceAll(/[^\w.-]+/g, "-")
        .replaceAll(/^[-.]+/g, "")
        .slice(0, 60) || "project",
    );
    await NodeFSP.mkdir(folder);
    await git(folder, ["init", "--quiet"]);
    return folder;
  }

  /** Begins with what a project of this computer from the same place has, so that need not travel. */
  async #fromHere(folder: string, remote: string): Promise<void> {
    const from = withoutKeys(remote);
    if (from === null) return;
    for (const own of this.#own()) {
      if (!NodeFS.existsSync(NodePath.join(own, ".git"))) continue;
      if ((await originOf(own)) !== from) continue;
      const head = await git(own, ["rev-parse", "--verify", "--quiet", "HEAD"], { fine: [0, 1] });
      if (head === "") continue;
      const names = "+HEAD:refs/interfusion/here";
      await git(folder, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", own, names]);
      return;
    }
  }

  #copiesOf(home: string): string {
    return NodePath.join(this.#within(home), "copies");
  }
  /** A path to one of that computer's copies here, and to nothing else. */
  #copyOf(home: string, folder: string): string {
    const root = this.#copiesOf(home);
    const under = NodePath.relative(NodeFS.realpathSync(root), folder).split(NodePath.sep);
    if (under.length !== 2 || under.includes("..")) throw new Refused(`${folder} is no copy here.`);
    return folder;
  }

  async #copy(home: string, one: MakeCopy): Promise<{ folder: string; branch: string }> {
    const project = await this.#project(home, one.project, one.title);
    const remote = one.remote === null ? null : withoutKeys(one.remote);
    if (remote !== null) await git(project, ["config", "remote.origin.url", remote]);
    // Its commit is kept under the chat's own name, so nothing else can take it away.
    await git(project, ["update-ref", keptAt(one.chat), one.commit]);
    return makeCopy({
      project,
      copy: { from: one.commit, branch: one.branch, fresh: false },
      about: one.about,
      root: this.#copiesOf(home),
      again: one.again === null ? null : this.#copyOf(home, one.again),
    });
  }

  /**
   * The person's own setup command of a project, right after its copy was made. It runs whatever the
   * agents may do, so only in that copy, and not once this computer takes nothing new.
   */
  async #setUp(
    home: string,
    { command, folder }: { command: string; folder: string },
    { stream }: Asked,
  ): Promise<void> {
    const no = this.#closed();
    if (no !== null) throw new Refused(no);
    const own = this.#copyOf(home, folder);
    const line = (body: unknown) => {
      if (!stream.closed && !stream.destroyed) stream.write(`${JSON.stringify(body)}\n`);
    };
    stream.respond({ ":status": 200 });
    const job = setUp({
      command,
      folder: own,
      env: this.#agents()[0]?.env ?? {},
      said: (words) => line({ said: words }),
    });
    stream.once("close", job.stop);
    line({ exit: await job.ended });
    stream.end();
  }

  #open(home: string, may: Access, one: OpenAgent): void {
    if (MORE.indexOf(one.access) > MORE.indexOf(may))
      throw new Refused(
        `This work may ${NAMED[one.access]}, and here it may only ${NAMED[may]}. Change that on this computer, or start it with less.`,
      );
    const agent = this.#agents().find(({ instanceId }) => instanceId === one.maker.instanceId);
    if (agent === undefined) throw new Refused(`There is no ${one.maker.instanceId} here.`);
    if (this.#chats.has(one.chat)) this.#close(one.chat);
    const hosted: Hosted = {
      home,
      title: one.title,
      at: now(),
      works: false,
      endedAt: 0,
      log: [],
      n: 0,
      sent: 0,
      did: new Map(),
      wake: () => {},
      gone: () => {},
      session: (agent.kind === "claude" ? startClaude : startCodex)({
        ...one,
        env: { ...agent.env, INTERFUSION_CHAT_ID: one.chat },
        files: this.#attachments.folder,
        before: (event) => this.#machine.before(one.chat, event),
        tools: {
          ...this.#tools,
          key: this.#keys.forChat(one.chat),
          guide: one.guide,
          given: one.given,
        },
        heard: (event) => {
          this.#heard(hosted, event);
          if (event.type !== "ended") return;
          if (event.reason === "signed-out" || event.how === "done")
            this.#answered(agent.instanceId, event.how !== "done");
        },
      }),
    };
    this.#chats.set(one.chat, hosted);
    const { pid } = hosted.session;
    const { instanceId } = one.maker;
    if (pid !== undefined)
      hosted.gone = this.#rooms.runs({ instanceId, projectId: null }, pid, one.chat);
    this.#changed();
  }

  #heard(one: Hosted, event: AgentEvent): void {
    if (event.type === "exit") one.gone();
    if (one.works && (event.type === "exit" || event.type === "ended")) {
      one.works = false;
      one.endedAt = Date.now();
      this.#changed();
    }
    const last = one.log.at(-1);
    // What is still being written adds up while nobody takes it, instead of piling up.
    if (
      event.type === "more" &&
      last?.event.type === "more" &&
      last.event.key === event.key &&
      last.n > one.sent
    )
      last.event = { ...last.event, text: last.event.text + event.text };
    else one.log.push({ n: (one.n += 1), event });
    one.wake();
  }

  async #events(home: string, chat: string, after: number, { stream }: Asked): Promise<void> {
    const one = this.#mine(home, chat);
    if (one === null || after > one.n) {
      // This computer started again meanwhile, and what ran here ended with it.
      stream.respond({ ":status": 410 }, { endStream: true });
      return;
    }
    one.log = one.log.filter(({ n }) => n > after);
    one.sent = after;
    stream.respond({ ":status": 200 });
    while (!stream.closed && !stream.destroyed) {
      const next = Promise.withResolvers<void>();
      one.wake = next.resolve;
      stream.once("close", next.resolve);
      for (const { n, event } of one.log) {
        if (n <= one.sent) continue;
        stream.write(`${JSON.stringify({ n, event } satisfies Numbered)}\n`);
        one.sent = n;
      }
      // It stays here until home says that it has it.
      await next.promise;
      stream.off("close", next.resolve);
    }
  }

  async #do(home: string, call: AgentCall): Promise<void> {
    const one = this.#mine(home, call.chat);
    if (call.do === "close") return one === null ? undefined : this.#close(call.chat);
    if (one === null) throw new Refused("The agent is no longer there.");
    // Asked again after the line broke, though it was heard the first time.
    let done = one.did.get(call.id);
    if (done === undefined) {
      one.did.set(call.id, (done = this.#tell(one, call)));
      // What was refused was not done, so it may be asked for once more.
      done.catch(() => one.did.delete(call.id));
    }
    await done;
  }

  async #tell(one: Hosted, call: AgentCall): Promise<void> {
    if (call.do === "send") {
      // What was at work when its hours ended may finish. A new turn waits for the next ones.
      const no = one.works ? null : this.#closed();
      if (no !== null) throw new Refused(no);
      one.works = true;
      this.#changed();
      await one.session.send(call.send);
    }
    if (call.do === "stop") await one.session.stop();
    else if (call.do === "answer") one.session.answer(call.key, call.answer);
    else if (call.do === "have") one.log = one.log.filter(({ n }) => n > call.n);
  }

  #mine(home: string, chat: string): Hosted | null {
    const one = this.#chats.get(chat);
    return one?.home === home ? one : null;
  }

  #close(chat: string): void {
    const one = this.#chats.get(chat);
    if (one === undefined) return;
    this.#chats.delete(chat);
    one.gone();
    one.session.close();
    this.#changed();
  }
}

const now = () => new Date().toISOString();

/** A name another computer gave, as one folder's name. */
function safe(id: string): string {
  if (!/^[\w:-]{1,120}$/.test(id)) throw new Refused(`${id} is no name for a folder.`);
  return id.replaceAll(":", "-");
}
