/**
 * How much of a plan is used, in one shape for both agents. Claude and Codex say it when asked,
 * and again while they answer, so nobody has to keep asking.
 */
import type { ProviderConsumeResetCreditOutcome, ServerProviderUsageLimits, ServerProviderUsageWindow } from "../../lib/contracts/providerUsageLimits.ts";

export type UsageLimits = ServerProviderUsageLimits;
type Window = ServerProviderUsageWindow;

/** What an answer said in passing: only the windows it named, and until when it may not go on. */
export interface LimitsHeard {
  readonly windows: ReadonlyArray<Window>;
  readonly until: string | null;
}

type Said = Record<string, any>;
const HOUR = 60;
const DAY = 24 * HOUR;
const CLAUDE = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: 5 * HOUR },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: 7 * DAY },
} as const;

const percent = (value: number) => Math.max(0, Math.min(100, value));
const stamp = (at: unknown) =>
  typeof at === "number" && at > 0
    ? new Date(at * 1000).toISOString()
    : typeof at === "string"
      ? new Date(at).toISOString()
      : undefined;
const resets = (at: unknown) => {
  const resetsAt = stamp(at);
  return resetsAt === undefined ? {} : { resetsAt };
};
const token = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/** The windows of one model alone count for no other model. */
const ONE_MODEL = "seven_day_";
export const counts = (window: Pick<Window, "id">, model: string): boolean =>
  !window.id.startsWith(ONE_MODEL) || token(model).includes(window.id.slice(ONE_MODEL.length));

const none = (reason: "unsupported" | "probeFailed", message?: string): UsageLimits => ({
  checkedAt: new Date().toISOString(),
  windows: [],
  unavailable: { reason, ...(message === undefined ? {} : { message }) },
});
export const unread = (message: string): UsageLimits => none("probeFailed", message);

/** Extra use that is paid for, in the smallest unit of its currency. */
function extra(limits: Said): Pick<UsageLimits, "overage" | "zeroSpendCap"> & { spent?: number } {
  const { spend, extra_usage: old } = limits;
  if (spend?.used != null && spend.limit != null && spend.used.currency === spend.limit.currency) {
    const cap = spend.limit.amount_minor as number;
    return {
      overage: {
        enabled: spend.enabled === true,
        usedMinor: spend.used.amount_minor,
        limitMinor: cap,
        currency: spend.used.currency,
        exponent: spend.used.exponent,
      },
      ...(spend.enabled === true && cap === 0 ? { zeroSpendCap: true } : {}),
      ...(spend.enabled === true && cap > 0
        ? { spent: (spend.used.amount_minor / cap) * 100 }
        : {}),
    };
  }
  return old == null ? {} : { overage: { enabled: old.is_enabled === true } };
}

/** Claude's answer to `get_usage`. */
export function claudeLimits(said: Said): UsageLimits {
  const limits = said["rate_limits"] as Said | null;
  if (said["rate_limits_available"] !== true) return none("unsupported");
  if (limits === null) return unread("Claude could not read its limits.");
  const { spent, ...paid } = extra(limits);
  const scoped = (limits["model_scoped"] ?? []) as ReadonlyArray<Said>;
  return {
    checkedAt: new Date().toISOString(),
    ...(said["subscription_type"] == null ? {} : { planType: String(said["subscription_type"]) }),
    ...paid,
    windows: [
      ...Object.entries(CLAUDE).flatMap(([id, named]): ReadonlyArray<Window> => {
        const one = limits[id] as Said | null | undefined;
        if (typeof one?.["utilization"] !== "number") return [];
        return [
          { id, ...named, usedPercent: percent(one["utilization"]), ...resets(one["resets_at"]) },
        ];
      }),
      ...scoped.flatMap((one): ReadonlyArray<Window> => {
        if (typeof one["utilization"] !== "number") return [];
        const name = String(one["display_name"]);
        return [
          {
            id: `${ONE_MODEL}${token(name)}`,
            kind: "weekly",
            label: `Weekly · ${name}`,
            windowDurationMins: 7 * DAY,
            usedPercent: percent(one["utilization"]),
            ...resets(one["resets_at"]),
          },
        ];
      }),
      ...(spent === undefined
        ? []
        : [
            {
              id: "monthly_spend",
              kind: "monthly" as const,
              label: "Monthly spend",
              usedPercent: percent(spent),
            },
          ]),
    ],
  };
}

/** What Claude says about them beside each answer. Here a share is 0 to 1. */
export function claudeHeard(info: Said): LimitsHeard {
  const all = (info["unifiedWindows"] ?? {}) as Record<string, Said | undefined>;
  return {
    windows: Object.entries(CLAUDE).flatMap(([id, named]) => {
      const one = all[id];
      if (typeof one?.["utilization"] !== "number") return [];
      const usedPercent = percent(one["utilization"] * 100);
      return [{ id, ...named, usedPercent, ...resets(one["resetsAt"]) }];
    }),
    until: info["status"] === "rejected" ? (stamp(info["resetsAt"]) ?? null) : null,
  };
}

function codexWindows(said: Said): ReadonlyArray<Window> {
  const one = (id: "primary" | "secondary"): ReadonlyArray<Window> => {
    const window = said[id] as Said | null | undefined;
    if (window == null) return [];
    const minutes = window["windowDurationMins"] as number | null | undefined;
    const [kind, label] =
      minutes == null
        ? (["other", "Plan"] as const)
        : minutes >= 28 * DAY
          ? (["monthly", "Monthly"] as const)
          : minutes >= 7 * DAY
            ? (["weekly", "Weekly"] as const)
            : (["session", "Session"] as const);
    return [
      {
        id,
        kind,
        label,
        usedPercent: percent(window["usedPercent"]),
        ...(minutes == null ? {} : { windowDurationMins: minutes }),
        ...resets(window["resetsAt"]),
      },
    ];
  };
  const own = said["individualLimit"] as Said | null | undefined;
  return [
    ...one("primary"),
    ...one("secondary"),
    ...(own == null
      ? []
      : [
          {
            id: "individual",
            kind: "monthly" as const,
            label: "Monthly credit limit",
            usedPercent: percent(100 - own["remainingPercent"]),
            ...resets(own["resetsAt"]),
          },
        ]),
  ];
}

/** Codex's answer to `account/rateLimits/read`. */
export function codexLimits(said: Said): UsageLimits {
  const main = (said["rateLimitsByLimitId"]?.codex ?? said["rateLimits"]) as Said;
  const { credits, planType, spendControlReached } = main;
  const saved = said["rateLimitResetCredits"] as Said | null | undefined;
  const ends = ((saved?.["credits"] ?? []) as ReadonlyArray<Said>).flatMap((one) =>
    one["status"] === "available" && typeof one["expiresAt"] === "number" ? [one["expiresAt"]] : [],
  );
  return {
    checkedAt: new Date().toISOString(),
    windows: codexWindows(main),
    ...(planType == null || planType === "unknown" ? {} : { planType }),
    ...(spendControlReached == null ? {} : { spendControlReached }),
    ...(credits == null
      ? {}
      : {
          credits: {
            hasCredits: credits.hasCredits,
            unlimited: credits.unlimited,
            ...(credits.balance == null ? {} : { balance: credits.balance }),
          },
        }),
    ...(saved == null
      ? {}
      : {
          resetCredits: {
            availableCount: saved["availableCount"],
            ...(ends.length === 0 ? {} : { nextExpiresAt: stamp(Math.min(...ends))! }),
          },
        }),
  };
}

/** What Codex says about them while it answers, or null for a limit that is not the plan's own. */
export function codexHeard(said: Said): LimitsHeard | null {
  if (said["limitId"] != null && said["limitId"] !== "codex") return null;
  const windows = codexWindows(said);
  const full = windows.flatMap(({ usedPercent, resetsAt }) =>
    usedPercent >= 100 && resetsAt !== undefined ? [resetsAt] : [],
  );
  return {
    windows,
    until: said["rateLimitReachedType"] == null ? null : (full.toSorted().at(-1) ?? null),
  };
}

export type Redeemed = ProviderConsumeResetCreditOutcome;
