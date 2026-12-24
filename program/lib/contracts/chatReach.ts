/**
 * Where a chat may start work. The person's settings switch projects off for work from other chats;
 * one chat may differ from that, as they ticked for it. Its own project is always its own.
 */
import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";

/** Who hands out work: every chat, one lead in each project, or only the chat the person talks to. */
export const ProjectLeads = Schema.Literals(["auto", "always", "never"]);
export type ProjectLeads = typeof ProjectLeads.Type;

/** What was ticked for one chat. A chat without it follows the settings. */
export const ChatReach = Schema.Struct({
  /** Whether projects that are not named here follow the settings. If not, they are off. */
  others: Schema.Boolean,
  projects: Schema.Record(ProjectId, Schema.Boolean),
});
export type ChatReach = typeof ChatReach.Type;

export const EVERYWHERE: ChatReach = { others: true, projects: {} };
export const NOWHERE: ChatReach = { others: false, projects: {} };

export interface WorkPlaces {
  readonly reach: ChatReach | null;
  /** `closedProjects` of the settings. */
  readonly closed: ReadonlyArray<string>;
}

export const mayWorkIn = ({ reach, closed }: WorkPlaces, projectId: string): boolean => {
  const { others, projects } = reach ?? EVERYWHERE;
  return projects[projectId as ProjectId] ?? (others && !closed.includes(projectId));
};

/** The same with one project ticked or not. It names only what differs, so later settings count. */
export const reachWith = (
  { reach, closed }: WorkPlaces,
  projectId: string,
  may: boolean,
): ChatReach => {
  const { others, projects } = reach ?? EVERYWHERE;
  const { [projectId as ProjectId]: _, ...rest } = projects;
  const same = may ? others && !closed.includes(projectId) : !others;
  return { others, projects: same ? rest : { ...rest, [projectId]: may } };
};
