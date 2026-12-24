/** Whether a computer is ready for work: the same six things here and on every other one. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import type { ReadyCheckKind } from "../lib/contracts/portal.ts";

import type { Awake } from "./awake.ts";
import type { FoundAccount } from "./environment.ts";
import { git } from "./git.ts";
import { gb, type Machine } from "./machine.ts";
import type { Access, Agent } from "./model.ts";
import type { AgentAbout } from "./agents/about.ts";

/** An agent of this computer and what its program said about itself, or why it could not. */
export interface KnownAgent {
  readonly agent: Agent;
  readonly checkedAt: string;
  readonly about: AgentAbout | { readonly fault: string } | null;
  /** The first day its sign-in may end, when its program says so. */
  readonly endsOn: string | null;
  /** The accounts for it that are set on this computer. */
  readonly found: ReadonlyArray<FoundAccount>;
}

export interface Check {
  readonly kind: ReadyCheckKind;
  readonly name: string;
  readonly ok: boolean;
  /** The one thing that puts it right. */
  readonly fix?: string;
  /** The command that does it, to run on that computer. Only ever one of `DOES` below. */
  readonly run?: string;
}
/**
 * What a command puts right, and that command. It is shown to be copied and pasted, so home writes
 * it itself from what is wrong, and takes none from another computer.
 */
const DOES = {
  git: {
    fix: "Tell Git your name and email address.",
    run: 'git config --global user.name "Your name" && git config --global user.email you@example.com',
  },
  awake: {
    fix: "Let Interfusion keep it awake while agents work.",
    run: "interfusion settings set keepAwakeWhileAgentsWork true",
  },
} as const;
/** A check of another computer, with the command that belongs to it. */
export function withRun(check: Omit<Check, "run">): Check {
  const does = check.kind === "git" || check.kind === "awake" ? DOES[check.kind] : null;
  return does !== null && check.fix === does.fix ? { ...check, run: does.run } : check;
}
const ALL = new Intl.ListFormat("en");
/** Why nobody is signed in, with what is set on this computer and does not count. */
export function nobody(found: ReadonlyArray<FoundAccount>): string {
  const names = (used: boolean) => found.filter((one) => one.used === used).map(({ name }) => name);
  const [refused, off] = [names(true), names(false)];
  if (refused.length > 0)
    return `It did not accept ${ALL.format(refused)}, which is set on this computer. Replace it, or turn it off in AI accounts and sign in.`;
  return off.length === 0
    ? "Nobody is signed in to it."
    : `Nobody is signed in to it. ${ALL.format(off)} ${off.length === 1 ? "is" : "are"} set on this computer and turned off in AI accounts.`;
}

/** Why an agent cannot work on this computer, or null when it can. */
export const notReady = ({
  agent,
  about,
  found,
}: Pick<KnownAgent, "agent" | "about" | "found">): string | null =>
  !agent.on
    ? "It is turned off in AI accounts."
    : about === null
      ? "It has not answered yet."
      : "fault" in about
        ? about.fault
        : about.signedIn
          ? null
          : nobody(found);

const MAY: Record<Access, string> = {
  "approval-required": "Work asks before it changes or runs anything",
  "auto-accept-edits": "Work edits files by itself and asks before it runs commands",
  auto: "Work goes on by itself and asks before a risky step",
  "full-access": "Work may do everything",
};

type Kind = "claude" | "codex";
const NAMED: Record<Kind, string> = { claude: "Claude", codex: "Codex" };

export interface ReadyInput {
  readonly agents: () => ReadonlyArray<KnownAgent>;
  readonly met: () => Promise<void>;
  readonly projects: () => ReadonlyArray<{ readonly title: string; readonly folder: string }>;
  readonly machine: Machine;
  readonly settings: {
    readonly now: {
      readonly keepAwakeWhileAgentsWork: boolean;
      /** What work that starts here may do. */
      readonly defaultRuntimeMode: Access;
    };
  };
  readonly awake: Pick<Awake, "can">;
}

function ai(agents: ReturnType<ReadyInput["agents"]>): Check {
  const all = agents.map((one) => ({ kind: one.agent.kind, why: notReady(one) }));
  const not = all.flatMap(({ kind, why }) =>
    why === null ? [] : [`${NAMED[kind]}: ${why.replace(/\.$/u, "")}`],
  );
  const can = all.filter(({ why }) => why === null).map(({ kind }) => NAMED[kind]);
  const name = [...(can.length === 0 ? [] : [`${can.join(" and ")} can work`]), ...not].join(". ");
  // One is enough to begin with.
  return can.length > 0
    ? { kind: "ai", name, ok: true }
    : { kind: "ai", name, ok: false, fix: "Sign in to Claude or Codex." };
}

async function gitThere(): Promise<Check> {
  const home = NodeOS.homedir();
  const version = await git(home, ["--version"]).catch((error: Error) => error);
  if (version instanceof Error)
    return { kind: "git", name: version.message, ok: false, fix: "Install Git." };
  // Without a name it refuses to commit, and work that cannot commit cannot come home.
  const who = await git(home, ["config", "--global", "user.email"], { fine: [0, 1] });
  return who.trim() === ""
    ? {
        kind: "git",
        name: "Git does not know whose changes these are",
        ok: false,
        ...DOES.git,
      }
    : { kind: "git", name: `${version.trim()}, commits as ${who.trim()}`, ok: true };
}

function projects(all: ReturnType<ReadyInput["projects"]>): Check {
  const gone = all.find(({ folder }) => !NodeFS.existsSync(folder));
  if (gone !== undefined)
    return {
      kind: "project",
      name: `The folder of ${gone.title} is gone: ${gone.folder}`,
      ok: false,
      fix: "Put it back, or remove the project.",
    };
  const count = all.length;
  return { kind: "project", name: `${count} ${count === 1 ? "project" : "projects"}`, ok: true };
}

function room(machine: Machine): Check {
  const { disk, memory, mem_pressure } = machine.room;
  const free = `${gb(Math.max(0, memory.free_mem_after_reservations))} GB of memory and ${gb(disk.free_mb)} GB of disk free`;
  if (disk.pressure.ok && mem_pressure.ok) return { kind: "room", name: free, ok: true };
  const fix = disk.pressure.ok ? "Close what uses the most memory." : "Free some disk space.";
  return { kind: "room", name: `Too little for new work: ${free}`, ok: false, fix };
}

async function staysAwake({ awake, settings }: ReadyInput): Promise<Check> {
  if (!settings.now.keepAwakeWhileAgentsWork)
    return {
      kind: "awake",
      name: "It may go to sleep while agents work, as you set it",
      ok: false,
      ...DOES.awake,
    };
  const no = await awake.can();
  return no === null
    ? { kind: "awake", name: "Stays awake while agents work", ok: true }
    : {
        kind: "awake",
        name: `It may go to sleep while agents work: ${no}`,
        ok: false,
        fix: "Turn off automatic sleep in its settings.",
      };
}

const KINDS: ReadonlyArray<ReadyCheckKind> = ["ai", "git", "project", "room", "awake", "access"];

/**
 * Looks now, at everything or at one thing. `from` is the computer whose work it is asked for, when
 * that is another one.
 */
export function ready(
  input: ReadyInput,
  from: { readonly name: string; readonly may: Access } | null,
  only?: ReadyCheckKind,
): Promise<ReadonlyArray<Check>> {
  const look: Record<ReadyCheckKind, () => Promise<Check> | Check> = {
    ai: async () => {
      await input.met();
      return ai(input.agents());
    },
    git: gitThere,
    project: () =>
      from === null
        ? projects(input.projects())
        : { kind: "project", name: `Projects come from ${from.name} with the work`, ok: true },
    room: () => room(input.machine),
    awake: () => staysAwake(input),
    access: () => ({
      kind: "access",
      name: MAY[from?.may ?? input.settings.now.defaultRuntimeMode],
      ok: true,
    }),
  };
  return Promise.all((only === undefined ? KINDS : [only]).map((kind) => look[kind]()));
}
