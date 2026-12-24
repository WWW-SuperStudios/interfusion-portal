/**
 * Where Interfusion keeps its data when nobody says otherwise. Anywhere else is a practice copy: it
 * works, but never with what the person keeps on this computer for real, such as a sign-in.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Each stands directly in the person's own home. */
export const DATA_FOLDERS = {
  app: ".interfusion-v4",
  /** The app that runs from its source, beside the released one. */
  devApp: ".interfusion-v4-dev",
  /** The core as a service of a computer without the app. */
  service: ".interfusion",
} as const;

const real = (path: string): string => {
  try {
    return NodeFS.realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return NodePath.resolve(path);
  }
};

/** The home is asked of the account, not of `HOME`: a practice copy gets a `HOME` of its own. */
export const isDataFolder = (folder: string): boolean => {
  const { homedir } = NodeOS.userInfo();
  return Object.values(DATA_FOLDERS).some(
    (name) => real(NodePath.join(homedir, name)) === real(folder),
  );
};
