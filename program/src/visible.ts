/** Words that came from another computer, before a terminal shows them. */
import * as NodeUtil from "node:util";

/** What a terminal takes as a command, and what turns the direction of a line around. */
export const UNSEEN = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
const ALL_UNSEEN = new RegExp(`(?![\\n\\t])${UNSEEN.source}`, "gu");

/** Only what can be read: lines and tabs stay, and nothing moves the cursor or changes the window. */
export const visible = (text: string): string =>
  NodeUtil.stripVTControlCharacters(text).replaceAll(ALL_UNSEEN, "");
