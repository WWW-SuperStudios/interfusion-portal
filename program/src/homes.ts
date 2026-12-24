import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/** Where each agent keeps the person's own setup. */
export const homesOf = (env: Env) => ({
  claude: env["CLAUDE_CONFIG_DIR"] || NodePath.join(NodeOS.homedir(), ".claude"),
  codex: env["CODEX_HOME"] || NodePath.join(NodeOS.homedir(), ".codex"),
  /** Where Claude keeps the person's own tool servers. */
  claudeJson: NodePath.join(env["CLAUDE_CONFIG_DIR"] || NodeOS.homedir(), ".claude.json"),
  /** Skills every agent but Claude reads. */
  agents: NodePath.join(NodeOS.homedir(), ".agents"),
});

export const readOr = (file: string): string | null => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
};

/** The text of a file that may not be there yet, which then has none. */
export const textAt = (file: string): string => {
  const text = readOr(file);
  return text === null ? "" : text;
};
