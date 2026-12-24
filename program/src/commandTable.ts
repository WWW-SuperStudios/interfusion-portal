/** Every command of `interfusion-portal`: how it is typed, and what it does. Its help and its reading are one table. */
export interface Typed {
  readonly name: string;
  readonly about: string;
  /** What stands without a flag, in order. A `?` at its end: it may be left out. The last takes all words that are left. */
  readonly args: ReadonlyArray<string>;
  /** Flags with a value, or `yes` for one that is only there or not, and what each says. */
  readonly flags: Readonly<Record<string, readonly [value: string | "yes", about: string]>>;
  /** Which of the two sides types it. */
  readonly side: "home" | "helper" | "both" | "inner";
}
const ACCESS = "approval-required, auto-accept-edits, auto or full-access";

export const COMMANDS: ReadonlyArray<Typed> = [
  {
    name: "invite",
    side: "home",
    about: "Make this computer a home, and get the one line that adds another computer to it.",
    args: [],
    flags: {
      name: ["words", "What to call it."],
      whole: ["yes", "Give the whole computer, not a sealed space inside it. Linux only."],
      access: [ACCESS, "The most that work may do there. Left out: everything, in a sealed space."],
      hours: ["23:00-08:00", "When it takes work, by its own clock."],
      whose: [
        "mine or other",
        "Whose computer it is: yours, or somebody else's. It has to be said.",
      ],
      until: ["2027-01-31", "Until when it can be used. Left out: 24 hours."],
      computers: ["a number or any", "How many computers it adds. Left out: one."],
      at: [
        "address",
        "Where this computer is reached besides: a public address or your own VPN. More with commas.",
      ],
      much: [
        "little, half or most",
        "How much of it the space may use. Left out: it is asked there.",
      ],
      "no-ask": ["yes", "Add a computer without asking you. It asks when this is left out."],
    },
  },
  { name: "invitations", side: "home", about: "List your invitations.", args: [], flags: {} },
  {
    name: "end",
    side: "home",
    about: "End an invitation. Computers that joined stay.",
    args: ["invitation"],
    flags: {},
  },
  {
    name: "accept",
    side: "home",
    about: "Add a computer that came with your invitation.",
    args: ["computer"],
    flags: { replace: ["yes", "It takes the place of one you have, which then ends."] },
  },
  {
    name: "refuse",
    side: "home",
    about: "Turn away a computer that came with your invitation.",
    args: ["computer"],
    flags: {},
  },
  {
    name: "join",
    side: "helper",
    about:
      "Make this computer a helper of another, with an invitation. It says what that one gets here, and asks first.",
    args: ["invitation?"],
    flags: { yes: ["yes", "You know what it gives, and agree."] },
  },
  {
    name: "status",
    side: "both",
    about: "Say what this computer is, for whom, over which way, and what it does now.",
    args: [],
    flags: {},
  },
  {
    name: "list",
    side: "home",
    about: "List your computers with their room.",
    args: [],
    flags: {},
  },
  {
    name: "run",
    side: "home",
    about: "Run one command on another computer. Ends with its exit code.",
    args: ["computer", "command"],
    flags: { in: ["folder", "Where it runs there. Left out: the home folder."] },
  },
  {
    name: "send",
    side: "home",
    about: "Send a file to another computer.",
    args: ["computer", "file", "to?"],
    flags: { replace: ["yes", "Write over one that is there."] },
  },
  {
    name: "get",
    side: "home",
    about: "Get a file from another computer.",
    args: ["computer", "file", "to?"],
    flags: { replace: ["yes", "Write over one that is here."] },
  },
  {
    name: "start",
    side: "home",
    about:
      "Give Claude or Codex on another computer a task in a project folder of this one, and follow it.",
    args: ["computer", "task"],
    flags: {
      in: ["folder", "The project. Left out: this folder."],
      with: ["claude or codex", "Who does it. Left out: Claude."],
      model: ["name", "Its model. Left out: the usual one there."],
      access: [ACCESS, "What it may do. Left out: the most that was agreed."],
      quiet: ["yes", "Do not follow it."],
    },
  },
  { name: "runs", side: "home", about: "List the work you sent.", args: [], flags: {} },
  {
    name: "follow",
    side: "home",
    about: "Read along with a run until it is over.",
    args: ["run"],
    flags: {},
  },
  {
    name: "tell",
    side: "home",
    about: "Say something to a run, also one that is over.",
    args: ["run", "words"],
    flags: {},
  },
  {
    name: "stop",
    side: "home",
    about: "Stop a run. Its commits stay on its branch.",
    args: ["run"],
    flags: {},
  },
  {
    name: "answer",
    side: "home",
    about: "Answer what a run asks before a step: yes or no.",
    args: ["run", "yes-or-no", "why?"],
    flags: {},
  },
  {
    name: "hours",
    side: "both",
    about: "Say when a computer takes work: 23:00-08:00, or always.",
    args: ["computer-or-hours", "hours?"],
    flags: {},
  },
  {
    name: "rest",
    side: "both",
    about:
      "Let a computer rest: it takes no work until its hours, or until you start it. What runs there finishes.",
    args: ["computer?"],
    flags: {
      until: [
        "hours or start",
        "Until its next hours begin, or until you start it. Left out: its hours, when it has some.",
      ],
      now: ["yes", "Your work there stops now."],
      end: ["yes", "Start it again, also outside its hours."],
      why: ["words", "Why. An agent says it."],
    },
  },
  {
    name: "signin",
    side: "home",
    about: "Sign in to Claude or Codex on another computer, from here.",
    args: ["computer", "claude-or-codex"],
    flags: {
      way: ["name", "Another way than the usual subscription."],
      token: ["yes", "Give it a long-lived token you made. It is asked for and not shown."],
      ends: ["2027-01-31", "When that token ends."],
      out: ["yes", "Sign out there."],
    },
  },
  {
    name: "remove",
    side: "both",
    about: "On a home: remove a computer. On a helper: take Portal away from this one.",
    args: ["computer?"],
    flags: {
      finish: ["yes", "Only when no work of yours runs there."],
      anyway: ["yes", "Also when work there could not come home first. It is lost then."],
    },
  },
  {
    name: "update",
    side: "both",
    about: "Bring a computer to this version, or this one to the newest release.",
    args: ["computer?"],
    flags: {},
  },
  {
    name: "space",
    side: "both",
    about: "Show or change how much of a computer its agents have.",
    args: ["computer?"],
    flags: {
      cpus: ["number", "Processors."],
      memory: ["GB", "Memory."],
      disk: ["GB", "Disk. It only grows."],
    },
  },
  {
    name: "tailscale",
    side: "helper",
    about: "Turn on Tailscale here, for a home in another network.",
    args: [],
    flags: {},
  },
  {
    name: "log",
    side: "both",
    about: "Show the last lines of Portal's log here.",
    args: [],
    flags: {},
  },
  {
    name: "service",
    side: "both",
    about: "Start Portal with this computer, or no more: on or off.",
    args: ["on-or-off"],
    flags: {},
  },
  // What the scripts use.
  { name: "serve", side: "inner", about: "Run in this terminal.", args: [], flags: {} },
  { name: "check", side: "inner", about: "Start every part once, and end.", args: [], flags: {} },
  {
    name: "here",
    side: "inner",
    about: "Read what the setup says about this computer.",
    args: [],
    flags: {},
  },
  {
    name: "wish",
    side: "inner",
    about: "Say what the space asks of the computer around it.",
    args: [],
    flags: {},
  },
  {
    name: "knock",
    side: "inner",
    about: "Call home for a computer that is being set up, and tell how far it is.",
    args: ["folder", "script"],
    flags: {},
  },
  {
    name: "take",
    side: "inner",
    about: "Take what home gave to the one that called for this space.",
    args: [],
    flags: {},
  },
  {
    name: "leave",
    side: "inner",
    about: "Sign out of what was signed in to from home, before Portal goes.",
    args: [],
    flags: {},
  },
  {
    name: "reach",
    side: "inner",
    about: "Wait until home answers.",
    args: [],
    flags: {},
  },
];
