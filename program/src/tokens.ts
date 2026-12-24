/** Tokens an agent used, by what they cost. */
export interface Tokens {
  readonly fresh: number;
  readonly cached: number;
  readonly written: number;
  /** The part of `written` that is kept for an hour. */
  readonly hour: number;
  readonly output: number;
}
const PARTS = ["fresh", "cached", "written", "hour", "output"] as const;
/** What came on top of what was known, or null when nothing did. */
export function more(now: Tokens, before: Tokens | undefined): Tokens | null {
  if (before === undefined) return PARTS.some((part) => now[part] > 0) ? now : null;
  const part = (name: (typeof PARTS)[number]) => now[name] - before[name];
  return PARTS.every((name) => part(name) === 0)
    ? null
    : {
        fresh: part("fresh"),
        cached: part("cached"),
        written: part("written"),
        hour: part("hour"),
        output: part("output"),
      };
}
