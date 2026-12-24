/**
 * Calls home for a computer that is only being set up, so that its person can say yes at once and
 * follow the setup there. It keeps nothing of its own: the script beside it writes how far it is into
 * `steps` and reads what home said from `said`, and hands `welcome` to the Portal it makes.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import type { PortalSetupStep } from "../lib/contracts/portal.ts";
import { PORTAL_SETUP_STEPS } from "../lib/contracts/portalSteps.ts";

import { type Coming, Invited, type Progress, readWords, Unreached } from "./invitations.ts";
import { Away, LINK_PORT } from "./link.ts";
import { Refused } from "./refused.ts";

type Step = PortalSetupStep["step"];
const WORDS: Record<Step, string> = {
  look: "Looking at this computer",
  join: "Joining home",
  space: "Making its space",
  install: "Installing Portal, Claude and Codex",
  check: "Checking that it can work",
};
/** The steps of a computer that has Portal already: only that one goes on, or none. */
export const allSteps = (works: Step | null): ReadonlyArray<PortalSetupStep> =>
  PORTAL_SETUP_STEPS.map((step, n) => ({
    step,
    words: WORDS[step],
    state:
      works === null || n < PORTAL_SETUP_STEPS.indexOf(works)
        ? "done"
        : step === works
          ? "works"
          : "waits",
  }));

/** What a script gives it to begin with. */
export interface Knock extends Pick<Coming, "space"> {
  readonly invitation: string;
  readonly id: string;
  readonly name: string;
  readonly platform: string;
}
export function knockFrom(text: string): Knock {
  const said = JSON.parse(text) as Partial<Knock>;
  const { invitation, id, name, platform, space } = said;
  if ([invitation, id, name, platform].some((one) => typeof one !== "string" || one === ""))
    throw new Refused("The setup did not say what computer this is.");
  if (space !== "sealed" && space !== "whole")
    throw new Refused("The setup did not say its space.");
  return said as Knock;
}

// Three lines on a screen say enough; all of it stands in the log there.
const SENTENCE = 400;
/** `<step> <state> <words>`, one a line; the last of a step counts. Another line stands beneath `stopped`. */
function progressIn(file: string, joined: boolean): Progress {
  const said = new Map<
    string,
    { readonly state: PortalSetupStep["state"]; readonly words: string }
  >();
  let fault: Progress["fault"];
  for (const line of NodeFS.readFileSync(file, "utf8").split("\n")) {
    // The end of a log may be long, and home shows a sentence.
    const [step = "", state = "", words = "", next = ""] = line
      .split("\t")
      .map((one) => one.slice(0, SENTENCE));
    if (state !== "works" && state !== "done" && state !== "stopped") continue;
    said.set(step, { state, words });
    fault = state === "stopped" ? { words, next } : undefined;
  }
  said.set("join", { state: joined ? "done" : "works", words: WORDS.join });
  const steps = PORTAL_SETUP_STEPS.map((step): PortalSetupStep => {
    const { state = "waits", words = WORDS[step] } = said.get(step) ?? {};
    return { step, state, words };
  });
  return { steps, ...(fault === undefined ? {} : { fault }) };
}

// Nothing says that a home which was cut off is there again.
const AGAIN_MS = 5_000;
// How late a step may show at home.
const LOOK_MS = 500;

/**
 * Until the setup is through, or the script that began it is gone. Ends with 3 when no way leads
 * home at all, and with 1 when home said no.
 */
export async function knock(folder: string, from: Knock, script: number): Promise<number> {
  const say = (word: string, words: string) =>
    NodeFS.appendFileSync(
      NodePath.join(folder, "said"),
      `${word}\t${words.replaceAll(/\s+/g, " ")}\n`,
    );
  try {
    return await calls(folder, from, script, say);
  } catch (error) {
    say("broke", (error as Error).message);
    throw error;
  }
}

async function calls(
  folder: string,
  from: Knock,
  script: number,
  say: (word: string, words: string) => void,
): Promise<number> {
  const at = (name: string) => NodePath.join(folder, name);
  const { invitation, space, id, name, platform } = from;
  const coming: Coming = { from: { id, name, platform, port: LINK_PORT }, space };
  const alive = () => {
    try {
      return process.kill(script, 0);
    } catch {
      return false;
    }
  };
  let joined = false;
  let called = false;
  for (;;) {
    let line: Invited;
    try {
      line = await Invited.call(invitation, coming);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (called && error instanceof Unreached && alive()) {
        await NodeTimersPromises.setTimeout(AGAIN_MS);
        continue;
      }
      say(error instanceof Unreached ? "away" : "refused", error.message);
      return error instanceof Unreached ? 3 : 1;
    }
    called = true;
    const { address } = line;
    const broke = line.closed();
    try {
      let last = progressIn(at("steps"), joined);
      const { home, asks, added } = await line.steps(last);
      joined ||= added;
      let no: Error | null = null;
      if (joined) say("added", home.name);
      else {
        say(asks ? "waits" : "calls", home.name);
        line
          .join()
          .then((welcome) => {
            // It holds the key, so it is written whole before the script hears of it.
            const all = JSON.stringify({ ...welcome, came: readWords(invitation).id, address });
            NodeFS.writeFileSync(at("welcome.part"), all, { mode: 0o600 });
            NodeFS.renameSync(at("welcome.part"), at("welcome"));
            joined = true;
            say("added", home.name);
          })
          .catch((error: Error) => {
            // Without an answer the line broke, and it calls again.
            if (!(error instanceof Away)) no = error;
          });
      }
      while (line.open) {
        const now = progressIn(at("steps"), joined);
        if (JSON.stringify(now) !== JSON.stringify(last)) await line.steps(now);
        last = now;
        if (no !== null) throw no;
        const over = now.fault !== undefined || now.steps.every(({ state }) => state === "done");
        if (over || !alive()) {
          line.close();
          await broke;
          return 0;
        }
        await Promise.race([broke, NodeTimersPromises.setTimeout(LOOK_MS)]);
      }
    } catch (error) {
      if (line.open && error instanceof Refused) {
        say("refused", error.message);
        line.close();
        return 1;
      }
      // The line broke while something was asked. It calls again.
      if (line.open) throw error;
    }
  }
}
