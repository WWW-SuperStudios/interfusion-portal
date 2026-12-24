/** The words Portal and the app share: what an agent does, and what a computer is to another. */
import type { ChatReach } from "../lib/contracts/chatReach.ts";
import type { PortalRoom, PortalWhose as Whose } from "../lib/contracts/portal.ts";

/** What an agent may do without asking. */
export type Access = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export type AgentKind = "claude" | "codex";

/** Which account of which agent answers, with which model. */
export interface Maker {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

/** A copy of the project a chat asked for. It is made right before the first answer. */
export interface Copy {
  /** The branch it starts from. */
  readonly from: string;
  /** What to call its own branch, or null to name it after the message. */
  readonly branch: string | null;
  /** Start from what the remote has now. */
  readonly fresh: boolean;
}

/** A file somebody added to a message. It is kept beside the store, by its id. */
export interface Attached {
  readonly id: string;
  readonly kind: "image" | "file";
  readonly name: string;
  readonly type: string;
  readonly size: number;
  /** Where the picture was taken, as the screen described it. */
  readonly source?: unknown;
}

export interface Job {
  readonly id: string;
  readonly kind: "command" | "helper" | "other";
  readonly about: string;
}

/** Why an answer ended without being finished. */
export type EndReason =
  | "person"
  | "restart"
  | "limit"
  | "signed-out"
  /** Another program renews the same sign-in just now. */
  | "renewing"
  | "no-internet"
  | "agent-ended"
  | "refused"
  | "unknown";

export type ItemState = "working" | "waiting" | "done" | "failed" | "stopped";

export interface FileEdit {
  readonly path: string;
  readonly change: "add" | "delete" | "update";
  readonly from?: string;
  readonly diff?: string;
  readonly added: number;
  readonly removed: number;
}

export interface Question {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly many: boolean;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
}

export type ItemBody =
  | {
      readonly kind: "person";
      readonly text: string;
      readonly files: ReadonlyArray<Attached>;
      /** What the marks in the text stand for: files, chats, spots on a page. */
      readonly context: unknown;
      /** Added to an answer that was already being written. */
      readonly steer: boolean;
      readonly by: "person" | "agent" | "app";
      /** Its answer knows nothing of what stands above it. */
      readonly fresh?: true;
    }
  | { readonly kind: "words"; readonly text: string; readonly last: boolean }
  | { readonly kind: "thought"; readonly text: string }
  | {
      readonly kind: "command";
      readonly command: string;
      readonly title: string | null;
      readonly output: string;
      readonly exit: number | null;
    }
  | { readonly kind: "edit"; readonly files: ReadonlyArray<FileEdit> }
  | { readonly kind: "find"; readonly pattern: string; readonly files: ReadonlyArray<string> }
  | {
      readonly kind: "web";
      readonly queries: ReadonlyArray<string>;
      /** What was found, when the agent said it. */
      readonly results?: ReadonlyArray<{
        readonly title?: string;
        readonly url?: string;
        readonly snippet?: string;
      }>;
    }
  | {
      readonly kind: "todo";
      readonly steps: ReadonlyArray<{
        readonly text: string;
        readonly state: "pending" | "working" | "done";
      }>;
    }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly input: unknown;
      readonly output: string;
    }
  | {
      readonly kind: "helper";
      /** The chat of a worker. Left out: a helper inside the agent's own program. */
      readonly worker?: { readonly chatId: string; readonly instanceId: string };
      readonly prompt: string;
      readonly title: string | null;
      readonly result: string | null;
    }
  | {
      readonly kind: "approve";
      readonly askId: string;
      readonly what: "command" | "edit" | "other";
      readonly prompt: string;
      readonly reason: string | null;
      /** A yes is for this once: the next one asks again. */
      readonly single?: true;
    }
  | { readonly kind: "ask"; readonly askId: string; readonly questions: ReadonlyArray<Question> }
  | {
      readonly kind: "notice";
      readonly text: string;
      readonly level: "info" | "warning";
      /** A tool the person has to sign in to. `asked` when the agent just added it for them. */
      readonly signIn?: { readonly tool: string; readonly asked: boolean };
    }
  | { readonly kind: "error"; readonly text: string; readonly reason: EndReason }
  | { readonly kind: "compacted" };

export type Answer =
  | { readonly kind: "yes"; readonly always: boolean }
  | { readonly kind: "no"; readonly words: string | null; readonly stop: boolean }
  | { readonly kind: "answers"; readonly answers: Readonly<Record<string, ReadonlyArray<string>>> };

/** Another computer of the person, paired with this one. */
export interface Computer {
  readonly id: string;
  readonly kind: "computer";
  readonly name: string;
  readonly platform: string;
  /** What only the two of them know. */
  readonly key: string;
  /** It keeps the Portal of this computer up to date: the first home that added it. */
  readonly keeps?: boolean;
  /** The invitation this computer came with. */
  readonly came?: string;
  /** The id it knows this computer by, when that is another one than this program's own. */
  readonly as?: string;
  /** Where it was reached or said it can be. */
  readonly addresses: ReadonlyArray<string>;
  /** The most that work from there may do here, or null when it may send none. */
  readonly may: Access | null;
  /** The most that work from here may do there, or null when it takes none. */
  readonly does: Access | null;
  /** Why no new work goes there for now. */
  readonly paused: string | null;
  /** The pause is a rest somebody asked for. It is kept here because that computer knows no hours yet. */
  readonly restsHere?: boolean;
  /** It goes once its last work has ended. */
  readonly leaving: boolean;
  /** Whose computer it is. Left out for one that never said. */
  readonly whose?: Whose;
  /** Which projects may go there, when that differs from the settings. */
  readonly reach?: ChatReach | null;
  /** The person lets its chats use the web tools they signed in to. Asked only for somebody else's. */
  readonly webTools?: boolean;
  /** It takes no work until then, by its hours or the person's word; null when only somebody ends it. */
  readonly rests?: { readonly until: string | null } | null;
  readonly since: string;
  readonly seenAt: string;
}

/** One account of one agent, as the person set it up. */
export interface Agent {
  readonly instanceId: string;
  readonly kind: AgentKind;
  /** The person may turn one off, on this computer. */
  readonly on: boolean;
  readonly env: Readonly<Record<string, string>>;
}

/** What an invitation gives to a computer that uses it. */
export interface Gives {
  readonly space: "sealed" | "whole";
  readonly access: Access;
  readonly hours: string | null;
  /** How much of it may be used; left out when it is asked on the new computer. */
  readonly room?: PortalRoom;
  /** As the person at home says it. What the new computer says about it counts nowhere. */
  readonly whose: Whose;
  /** Which projects may go there; null for every one the settings allow. */
  readonly projects: ChatReach | null;
}
/** One line that adds computers. Its secret is in the line and nowhere here. */
export interface Invitation {
  readonly id: string;
  readonly kind: "invitation";
  readonly name: string | null;
  readonly by: "person" | "agent";
  readonly createdAt: string;
  readonly endsAt: string;
  /** How many computers it may add, or null for any number. */
  readonly most: number | null;
  readonly used: number;
  readonly asks: boolean;
  readonly gives: Gives;
  /** The key of the line it opens, and what proves the secret itself. Neither gives the secret back. */
  readonly line: string;
  readonly proof: string;
  /** The key only this home has (Ed25519, PKCS 8). The line names its public half. */
  readonly signs: string;
  /** Since when the person ended it. */
  readonly endedAt: string | null;
}
