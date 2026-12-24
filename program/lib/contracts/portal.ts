import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, PositiveInt, ThreadId } from "./baseSchemas.ts";
import { ChatReach } from "./chatReach.ts";
import { PORTAL_SETUP_STEPS } from "./portalSteps.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { RuntimeMode } from "./runtimeMode.ts";

/** The person's computers as the run door reports them (`door status --json` on each). */

export const PortalJob = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Schema.String),
  /** The chat of this computer that does it there. */
  threadId: Schema.optionalKey(ThreadId),
  /** The chat here that sent it there. */
  sentBy: Schema.optionalKey(ThreadId),
  /** Why the placer chose that computer. */
  placed: Schema.optionalKey(Schema.String),
});
export type PortalJob = typeof PortalJob.Type;

/** What is looked at before work goes to a computer, in the order a person reads it. */
export const ReadyCheckKind = Schema.Literals(["ai", "git", "project", "room", "awake", "access"]);
export type ReadyCheckKind = typeof ReadyCheckKind.Type;

/** One sentence for what is wrong, and the one thing that puts it right. */
export const PortalFault = Schema.Struct({
  words: Schema.String,
  next: Schema.String,
  /** The command that does it, on the computer it is about. */
  run: Schema.optionalKey(Schema.String),
});
export type PortalFault = typeof PortalFault.Type;

/** Whose computer it is. The owner of somebody else's can look into what runs on it. */
export const PortalWhose = Schema.Literals(["mine", "other"]);
export type PortalWhose = typeof PortalWhose.Type;

/** When a computer takes work, by its own clock: `23:00-08:00`. The end may be on the next day. */
export const WorkHours = Schema.String.check(
  Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, {
    expected: "hours like 23:00-08:00",
  }),
);
export type WorkHours = typeof WorkHours.Type;

export const PortalTimes = Schema.Struct({
  /** The hours in which it takes work; null for always. */
  hours: Schema.NullOr(WorkHours),
  /** What somebody set on that computer itself, which only they can widen; null for no limit. */
  most: Schema.NullOr(WorkHours),
  takes: Schema.Boolean,
  /** Whether that follows from the hours, or somebody let it rest or ended that. */
  by: Schema.Literals(["hours", "person"]),
  /** Why it rests, when somebody said so. */
  why: Schema.optionalKey(Schema.String),
  /** When that changes by itself; null for never. A computer that rests is back then. */
  until: Schema.NullOr(Schema.String),
});
export type PortalTimes = typeof PortalTimes.Type;

/** How much of a computer its space may use: a share of what is there, or numbers, which win. */
export const PortalRoom = Schema.Struct({
  much: Schema.optionalKey(Schema.Literals(["little", "half", "most"])),
  cpus: Schema.optionalKey(PositiveInt),
  memoryMb: Schema.optionalKey(PositiveInt),
  diskMb: Schema.optionalKey(PositiveInt),
});
export type PortalRoom = typeof PortalRoom.Type;

const spaceRoom = {
  cpus: NonNegativeInt,
  memoryMb: NonNegativeInt,
  diskMb: NonNegativeInt,
};
/** What of a computer the agents have: a sealed space inside it, or all of it. */
export const PortalSpace = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("sealed"),
    ...spaceRoom,
    /** What somebody on that computer allowed. More than this is set only there. */
    most: Schema.Struct(spaceRoom),
    /** What was asked for and comes once nothing runs there. */
    coming: Schema.optionalKey(Schema.Struct(spaceRoom)),
  }),
  Schema.Struct({ kind: Schema.Literal("whole") }),
]);
export type PortalSpace = typeof PortalSpace.Type;

/** How one AI is signed in on a computer. */
export const PortalSignIn = Schema.Struct({
  agent: ProviderInstanceId,
  ready: Schema.Boolean,
  why: Schema.optionalKey(Schema.String),
  /** A long-lived one the person made and gave this computer. It is never shown again. */
  token: Schema.optionalKey(
    Schema.Struct({
      since: Schema.String,
      endsAt: Schema.String,
      /** It ends within two weeks, or has ended. */
      ending: Schema.Boolean,
    }),
  ),
});
export type PortalSignIn = typeof PortalSignIn.Type;

/** Which of the ways between two computers is in use. */
export const PortalWay = Schema.Literals(["network", "tailscale", "address"]);
export type PortalWay = typeof PortalWay.Type;

/** What the one who set it up chose, or an invitation says for them. */
const chosen = {
  space: Schema.Literals(["sealed", "whole"]),
  access: RuntimeMode,
};
export const PortalInvitation = Schema.Struct({
  id: Schema.String,
  /** What the person calls it. */
  name: Schema.optionalKey(Schema.String),
  state: Schema.Literals(["open", "used", "ended", "over"]),
  by: Schema.Literals(["person", "agent"]),
  createdAt: Schema.String,
  endsAt: Schema.String,
  /** How many computers it may add; null for any number. */
  most: Schema.NullOr(PositiveInt),
  used: NonNegativeInt,
  /** Whether the person says yes to each computer. */
  asks: Schema.Boolean,
  gives: Schema.Struct({
    ...chosen,
    hours: Schema.NullOr(WorkHours),
    /** How much of it may be used. Left out: it is asked on the new computer. */
    room: Schema.optionalKey(PortalRoom),
    /** Said by whoever invites. The new computer is not asked. */
    whose: PortalWhose,
    /** Which projects may go there; null for every one the settings allow. */
    projects: Schema.NullOr(ChatReach),
  }),
});
export type PortalInvitation = typeof PortalInvitation.Type;

export const PortalSetupStep = Schema.Struct({
  step: Schema.Literals(PORTAL_SETUP_STEPS),
  state: Schema.Literals(["waits", "works", "done", "stopped"]),
  /** The words the terminal there shows for it. */
  words: Schema.String,
});
export type PortalSetupStep = typeof PortalSetupStep.Type;
/** A computer that is being set up with an invitation, from its first contact on. */
export const PortalSetup = Schema.Struct({
  /** The id the computer has once it is added. */
  id: EnvironmentId,
  invitation: Schema.String,
  name: Schema.String,
  platform: Schema.String,
  /** The computer of this id that is there already, which is removed before this one is added. */
  replaces: Schema.optionalKey(Schema.String),
  whose: PortalWhose,
  ...chosen,
  at: Schema.String,
  changedAt: Schema.String,
  /** `asks`: it waits for the person's yes. `gone`: it was not heard for a while. */
  state: Schema.Literals(["works", "asks", "stopped", "gone", "done"]),
  steps: Schema.Array(PortalSetupStep),
  fault: Schema.optionalKey(PortalFault),
});
export type PortalSetup = typeof PortalSetup.Type;

export const PortalMachine = Schema.Struct({
  /** Absent for the computer this answer comes from. */
  environmentId: Schema.optionalKey(EnvironmentId),
  name: Schema.String,
  online: Schema.Boolean,
  self: Schema.optionalKey(Schema.Boolean),
  platform: Schema.optionalKey(Schema.String),
  load: Schema.optionalKey(Schema.Number),
  cores: Schema.optionalKey(NonNegativeInt),
  /** What new work could take, after every reservation: the number the placer compares. */
  memoryAvailableMb: Schema.optionalKey(Schema.Number),
  memoryTotalMb: Schema.optionalKey(Schema.Number),
  agents: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The most that work from here may do there. Absent when it takes none. */
  access: Schema.optionalKey(RuntimeMode),
  /** Why no new work goes there for now. */
  paused: Schema.optionalKey(Schema.String),
  /** It goes once its work has ended. */
  leaving: Schema.optionalKey(Schema.Boolean),
  /** Its agents that cannot work there, each with why. */
  notReady: Schema.optionalKey(
    Schema.Array(Schema.Struct({ agent: Schema.String, why: Schema.String })),
  ),
  /** When it was last heard. */
  seenAt: Schema.optionalKey(Schema.String),
  way: Schema.optionalKey(PortalWay),
  whose: Schema.optionalKey(PortalWhose),
  space: Schema.optionalKey(PortalSpace),
  /** Absent for one that knows no hours. One that rests is not away, also when it does not answer. */
  times: Schema.optionalKey(PortalTimes),
  signIns: Schema.optionalKey(Schema.Array(PortalSignIn)),
  /** Which projects may go there, when that differs from the settings. */
  projects: Schema.optionalKey(ChatReach),
  /** What it runs, and whether an update from here would change that. */
  version: Schema.optionalKey(Schema.Struct({ runs: Schema.String, update: Schema.Boolean })),
  /** What keeps it from work and is no matter of one agent. */
  fault: Schema.optionalKey(PortalFault),
  /** Work sent from here that has not ended. While it is not online nobody knows its state. */
  jobs: Schema.optionalKey(Schema.Array(PortalJob)),
});
export type PortalMachine = typeof PortalMachine.Type;

export const PortalMachinesResult = Schema.Struct({
  /** False where the run door is not installed. */
  installed: Schema.Boolean,
  machines: Schema.Array(PortalMachine),
  /** Why the list is short, said once: e.g. other machines are not read yet. */
  note: Schema.optionalKey(Schema.String),
  /** While other computers may find this one, and those that ask to join. */
  joining: Schema.optionalKey(
    Schema.Struct({
      endsAt: Schema.String,
      access: RuntimeMode,
      requests: Schema.Array(
        Schema.Struct({
          id: EnvironmentId,
          name: Schema.String,
          code: Schema.String,
          at: Schema.String,
          /** The computer whose place it takes, when it did not show that it is the same one. */
          replaces: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  /** The newest first. One that is over stays a while, so that nobody wonders about it. */
  invitations: Schema.optionalKey(Schema.Array(PortalInvitation)),
  setups: Schema.optionalKey(Schema.Array(PortalSetup)),
});
export type PortalMachinesResult = typeof PortalMachinesResult.Type;

export class PortalError extends Schema.TaggedError<PortalError>()("PortalError", {
  message: Schema.String,
}) {}
