/** Which computer somebody means who typed something for one. */
import { Refused } from "./refused.ts";

/** By its id, or by a name that only one of them has. A computer chooses its name, so two may share one. */
export function named<A extends { readonly id: string; readonly name: string }>(
  all: ReadonlyArray<A>,
  typed: string,
): A | undefined {
  const one = all.find(({ id }) => id === typed);
  if (one !== undefined) return one;
  const words = typed.toLowerCase();
  const same = all.filter(({ name }) => name.toLowerCase() === words);
  if (same.length > 1)
    throw new Refused(
      `${same.length} computers are called ${typed}. Say which one by its id: ${same.map(({ id }) => id).join(", ")}.`,
    );
  return same[0];
}
