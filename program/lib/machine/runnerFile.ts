import * as NodeURL from "node:url";

/**
 * The door's executor file. It sits beside the door's code: this folder in source, the server
 * bundle's folder when built (apps/core vite.config.ts copies it there under this name).
 */
export const RUNNER_FILE = "runner.mjs";

/** The executor beside the module at `moduleUrl` (the door passes its own import.meta.url). */
export const runnerBeside = (moduleUrl: string): string =>
  NodeURL.fileURLToPath(new URL(RUNNER_FILE, moduleUrl));
