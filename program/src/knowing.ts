/** What the agents of this computer say about themselves: whether they are here, signed in, and their limits. */
import { about, claudeEnds } from "./agents/about.ts";
import { type UsageLimits, unread } from "./agents/limits.ts";
import type { Environment } from "./environment.ts";
import type { Agent } from "./model.ts";
import type { KnownAgent } from "./ready.ts";

const why = (error: unknown) => (error as Error).message;

interface KnowingInput {
  readonly agents: ReadonlyArray<Agent>;
  readonly surroundings: Environment;
  /** Where their programs are asked, a folder with nothing of a project in it. */
  readonly folder: string;
  /** Whether an answer was refused as signed out, whatever the program says of itself. */
  readonly refused: (instanceId: string) => boolean;
  readonly looked: (instanceId: string, signedIn: boolean) => void;
  readonly limits: (instanceId: string, now: UsageLimits) => void;
}

export class Knowing {
  readonly #input: KnowingInput;
  readonly #known: Map<string, Omit<KnownAgent, "found">>;
  readonly #listeners = new Set<() => void>();
  readonly #met = Promise.withResolvers<void>();

  constructor(input: KnowingInput) {
    this.#input = input;
    const checkedAt = new Date().toISOString();
    this.#known = new Map(
      input.agents.map((agent) => [
        agent.instanceId,
        { agent, checkedAt, about: null, endsOn: null },
      ]),
    );
  }

  /** Until every agent said what it has, which takes a second or two after the start. */
  readonly met = (): Promise<void> => this.#met.promise;

  /** Asks all of them for the first time. */
  start(): void {
    const all = this.#input.agents.map((agent) => this.look(agent).about);
    void Promise.all(all).then(() => this.#met.resolve());
  }

  listen(heard: () => void): () => void {
    this.#listeners.add(heard);
    return () => void this.#listeners.delete(heard);
  }
  readonly tell = (): void => {
    for (const heard of this.#listeners) heard();
  };

  agent(instanceId: string): Agent {
    return this.#known.get(instanceId)!.agent;
  }

  /** As they stand now: signed in is only what was not refused since. */
  readonly now = (): ReadonlyArray<KnownAgent> =>
    [...this.#known.values()].map((one) => {
      const { agent, about: said } = one;
      const refused = said !== null && !("fault" in said) && this.#input.refused(agent.instanceId);
      return {
        ...one,
        found: this.#input.surroundings.found(agent.kind),
        ...(refused ? { about: { ...said, signedIn: false } } : {}),
      };
    });

  /** Asks an agent again. It says what it is at once, and its limits a few seconds later. */
  look(agent: Agent): { readonly about: Promise<void>; readonly limits: Promise<void> } {
    const { instanceId, kind, env } = agent;
    const whose = { env, folder: this.#input.folder };
    const said = about(kind, whose);
    return {
      about: said.about
        .catch((error: unknown) => ({ fault: why(error) }))
        .then((now) => {
          const { endsOn } = this.#known.get(instanceId)!;
          const checkedAt = new Date().toISOString();
          this.#known.set(instanceId, { agent, checkedAt, about: now, endsOn });
          this.tell();
          if ("fault" in now) return;
          this.#input.looked(instanceId, now.signedIn);
          if (kind === "claude" && now.way === "account")
            void claudeEnds(whose).then((ends) => {
              this.#known.set(instanceId, { ...this.#known.get(instanceId)!, endsOn: ends });
              this.tell();
            });
        }),
      limits: said.limits
        .catch((error: unknown) => unread(why(error)))
        .then((now) => this.#input.limits(instanceId, now)),
    };
  }

  async lookWhole(agent: Agent): Promise<void> {
    const said = this.look(agent);
    await Promise.all([said.about, said.limits]);
  }

  /** What signing in and installing have to know of an agent after they are through. */
  readonly found = async (
    instanceId: string,
  ): Promise<{
    readonly here: boolean;
    readonly signedIn: boolean;
    readonly version: string | null;
  }> => {
    await this.look(this.agent(instanceId)).about;
    const { about: now } = this.#known.get(instanceId)!;
    return now === null || "fault" in now
      ? { here: false, signedIn: false, version: null }
      : { here: true, signedIn: now.signedIn, version: now.version };
  };
}
