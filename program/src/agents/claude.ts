/**
 * Claude, through the person's own `claude` program in its stream mode: one JSON message a line.
 * The program signs in, stores its chats and applies its settings itself; this only talks to it.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { RUNNER_FILE } from "../../lib/machine/index.ts";

import type { Before } from "../machine.ts";
import type { Access, Answer, EndReason, FileEdit, Maker, Question } from "../model.ts";
import {
  type AgentItem,
  type AgentSession,
  countPatch,
  LineProgram,
  reasonOf,
  type StartInput,
  speaks,
  TOOLS_KEY,
} from "./agent.ts";
import { claudeHeard } from "./limits.ts";
import { called } from "./called.ts";
import { more, type Tokens } from "../tokens.ts";

const MODE: Record<Access, string> = {
  "approval-required": "manual",
  "auto-accept-edits": "acceptEdits",
  auto: "auto",
  "full-access": "bypassPermissions",
};

/** The tools it asks about first: its commands, and those that can change its own setup. */
const ASKED = "Bash|Write|Edit|MultiEdit|CronCreate|RemoteTrigger";

const effortOf = (maker: Maker): string | null => {
  const effort = maker.options?.find((option) => option.id === "effort")?.value;
  return typeof effort === "string" ? effort : null;
};

/** What a Claude chat that started this one leaves in the environment, and the new one must not read. */
const INHERITED =
  /^(CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|SSE_PORT|EXECPATH|CHILD_SESSION|TMPDIR|MAX_OUTPUT_TOKENS|ENABLE_SDK_\w+))$/;

const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part: { type?: string; text?: string }) =>
            part.type === "text" ? (part.text ?? "") : `[${part.type}]`,
          )
          .join("\n")
      : "";

interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: ReadonlyArray<string>;
}

/** Its code says whether somebody is signed in. For the rest its words say more than the code. */
const reasonOfFault = (code: string | null, status: unknown, words: string): EndReason => {
  const said = reasonOf(words);
  if (code !== "authentication_failed" || said === "renewing") return said;
  // It has the same code for an account that may not do this, which signing in again does not change.
  return status === 403 ? "unknown" : "signed-out";
};

/** An edit as Claude reports it once it is made. */
function editOf(path: string, result: Record<string, any> | undefined): FileEdit {
  const hunks = (result?.["structuredPatch"] ?? []) as ReadonlyArray<Hunk>;
  const created = result?.["type"] === "create";
  const written = String(result?.["content"] ?? "")
    .replace(/\n$/, "")
    .split("\n");
  const all =
    created && hunks.length === 0
      ? [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: written.length,
            lines: written.map((line) => `+${line}`),
          },
        ]
      : hunks;
  if (all.length === 0) return { path, change: created ? "add" : "update", added: 0, removed: 0 };
  const diff = [
    `--- ${created ? "/dev/null" : `a/${path}`}`,
    `+++ b/${path}`,
    ...all.flatMap((hunk) => [
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      ...hunk.lines,
    ]),
  ].join("\n");
  return { path, change: created ? "add" : "update", diff, ...countPatch(diff) };
}

/** A tool Claude uses, in the core's words. */
function toolItem(
  name: string,
  input: Record<string, any>,
  done?: { readonly output: string; readonly result: Record<string, any> | undefined },
): AgentItem {
  switch (name) {
    case "Bash":
      return {
        kind: "command",
        command: String(input["command"] ?? ""),
        title: (input["description"] as string | undefined) ?? null,
        output: done?.output ?? "",
        exit: null,
      };
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return {
        kind: "edit",
        files: [editOf(String(input["file_path"] ?? input["notebook_path"] ?? ""), done?.result)],
      };
    case "Grep":
    case "Glob":
      return {
        kind: "find",
        pattern: String(input["pattern"] ?? ""),
        files: (done?.result?.["filenames"] as ReadonlyArray<string> | undefined) ?? [],
      };
    case "WebSearch":
    case "WebFetch":
      return { kind: "web", queries: [String(input["query"] ?? input["url"] ?? "")] };
    case "TodoWrite":
      return {
        kind: "todo",
        steps: ((input["todos"] ?? []) as ReadonlyArray<{ content: string; status: string }>).map(
          (step) => ({
            text: step.content,
            state:
              step.status === "completed"
                ? "done"
                : step.status === "in_progress"
                  ? "working"
                  : "pending",
          }),
        ),
      };
    case "Agent":
    case "Task":
      return {
        kind: "helper",
        prompt: String(input["prompt"] ?? ""),
        title: (input["description"] as string | undefined) ?? null,
        result: done?.output ?? null,
      };
    default:
      return { kind: "tool", ...called({ name, input }), output: done?.output ?? "" };
  }
}

const questionsOf = (input: Record<string, any>): ReadonlyArray<Question> =>
  ((input["questions"] ?? []) as ReadonlyArray<Record<string, any>>).map((question) => ({
    // Claude reads its answers back by the question's own words.
    id: String(question["question"]),
    header: String(question["header"] ?? "Question"),
    question: String(question["question"]),
    many: question["multiSelect"] === true,
    options: (question["options"] ?? []) as Question["options"],
  }));

export function startClaude(input: StartInput): AgentSession {
  const { heard } = input;
  const effort = effortOf(input.maker);
  let { model } = input.maker;
  let { access } = input;
  let working = false;
  let stopping = false;
  /** How many jobs it has running beside the answer. */
  let jobs = 0;
  /** Messages handed over that it has not taken up yet. An answer is not over while one waits. */
  const waiting = new Map<string, string>();
  /** Words it never took up because it was stopped. The next message brings them. */
  let unread: Array<string> = [];
  const tools = new Map<
    string,
    { name: string; input: Record<string, any>; under: string | null }
  >();
  const asks = new Map<string, { input: Record<string, any>; suggestions: unknown }>();
  /** Per writer (the chat, or a helper): the message and part it is on. */
  const writing = new Map<string | null, { message: string; part: number; model?: string }>();

  /** Claude's own code for what went wrong in this answer. */
  let fault: string | null = null;
  /** Claude's own name for the last thing it said here: a place it can go on from later. */
  let lastSaid: string | null = null;
  /** What was told of each message. Claude says it more than once, and more each time. */
  let told = new Map<string, Tokens>();
  const used = (id: string, by: string, said: Record<string, any> | undefined) => {
    if (said === undefined) return;
    const before = told.get(id);
    const most = (name: string, had = 0) => Math.max(had, Number(said[name] ?? 0));
    const now = {
      fresh: most("input_tokens", before?.fresh),
      cached: most("cache_read_input_tokens", before?.cached),
      written: most("cache_creation_input_tokens", before?.written),
      hour: Math.max(
        before?.hour ?? 0,
        Number(said["cache_creation"]?.ephemeral_1h_input_tokens ?? 0),
      ),
      output: most("output_tokens", before?.output),
    };
    told.set(id, now);
    const tokens = more(now, before);
    if (tokens !== null) heard({ type: "used", model: by, tokens });
  };

  /** What its last request brought along is what it holds in mind. */
  let holding = 0;
  const holds = (said: Record<string, any> | undefined) => {
    const now = [
      "input_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "output_tokens",
    ].reduce((sum, name) => sum + Number(said?.[name] ?? 0), 0);
    if (now === 0 || now === holding) return;
    holding = now;
    heard({ type: "full", used: now, window: null });
  };

  const send = (request: Record<string, unknown>) =>
    program.say({ type: "control_request", request_id: NodeCrypto.randomUUID(), request });
  const reply = (id: string, response: Record<string, unknown>) =>
    program.say({
      type: "control_response",
      response: { subtype: "success", request_id: id, response },
    });
  const before = (request: Record<string, any>) => {
    try {
      const { input: event } = request as { readonly input: Before };
      const home = input.env["CLAUDE_CONFIG_DIR"];
      return input.before(home === undefined ? event : { ...event, claude_home: home }) as Record<
        string,
        unknown
      >;
    } catch (error) {
      // A door that cannot decide lets nothing through.
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Not run: ${(error as Error).message}`,
        },
      };
    }
  };
  const wake = () => {
    if (working) return;
    working = true;
    heard({ type: "began" });
  };

  const onAsk = (id: string, request: Record<string, any>) => {
    const toolInput = (request["input"] ?? {}) as Record<string, any>;
    const name = String(request["tool_name"]);
    asks.set(id, { input: toolInput, suggestions: request["permission_suggestions"] });
    wake();
    if (name === "AskUserQuestion") {
      heard({
        type: "item",
        key: id,
        under: null,
        state: "waiting",
        body: { kind: "ask", questions: questionsOf(toolInput) },
      });
      return;
    }
    const command = name === "Bash";
    // The door puts its own runner in front of a command. The person decides on the command itself.
    const asked = tools.get(String(request["tool_use_id"]))?.input["command"];
    const through = command && String(toolInput["command"]).includes(RUNNER_FILE);
    const edit = "file_path" in toolInput || "notebook_path" in toolInput;
    heard({
      type: "item",
      key: id,
      under: null,
      state: "waiting",
      body: {
        kind: "approve",
        what: command ? "command" : edit ? "edit" : "other",
        prompt: command
          ? String(through ? (asked ?? toolInput["command"]) : toolInput["command"])
          : edit
            ? `${name} ${String(toolInput["file_path"] ?? toolInput["notebook_path"])}`
            : `${name} ${JSON.stringify(toolInput)}`,
        reason:
          (request["decision_reason"] as string | undefined) ??
          (request["description"] as string | undefined) ??
          null,
      },
    });
  };

  const onPart = (key: string, under: string | null, part: Record<string, any>) => {
    switch (part["type"]) {
      case "text":
        heard({
          type: "item",
          key,
          under,
          state: "done",
          body: { kind: "words", text: String(part["text"]), last: false },
        });
        return;
      case "thinking":
        if (String(part["thinking"] ?? "").trim() !== "")
          heard({
            type: "item",
            key,
            under,
            state: "done",
            body: { kind: "thought", text: String(part["thinking"]) },
          });
        return;
      case "tool_use": {
        const name = String(part["name"]);
        const toolInput = (part["input"] ?? {}) as Record<string, any>;
        tools.set(String(part["id"]), { name, input: toolInput, under });
        // The question itself is the item; its tool call would show it twice.
        if (name !== "AskUserQuestion")
          heard({
            type: "item",
            key: String(part["id"]),
            under,
            state: "working",
            body: toolItem(name, toolInput),
          });
        return;
      }
    }
  };

  const onLine = (message: Record<string, any>) => {
    const under = (message["parent_tool_use_id"] as string | null | undefined) ?? null;
    switch (message["type"]) {
      case "rate_limit_event":
        heard({ type: "limits", said: claudeHeard(message["rate_limit_info"]) });
        return;
      case "prompt_suggestion":
        heard({ type: "guess", words: String(message["suggestion"]).trim() });
        return;
      case "control_request":
        if (message["request"]?.subtype === "can_use_tool")
          onAsk(String(message["request_id"]), message["request"]);
        else if (message["request"]?.subtype === "hook_callback")
          reply(String(message["request_id"]), before(message["request"]));
        return;
      case "control_cancel_request": {
        const key = String(message["request_id"]);
        if (asks.delete(key)) heard({ type: "ask-gone", key });
        return;
      }
      case "system":
        if (message["subtype"] === "init")
          heard({ type: "session", native: String(message["session_id"]) });
        else if (message["subtype"] === "background_tasks_changed") {
          const tasks = message["tasks"] as ReadonlyArray<Record<string, unknown>>;
          jobs = tasks.length;
          heard({
            type: "jobs",
            jobs: tasks.map((task) => ({
              id: String(task["task_id"]),
              kind:
                task["task_type"] === "local_bash"
                  ? "command"
                  : task["task_type"] === "local_agent"
                    ? "helper"
                    : "other",
              about: String(task["description"]),
            })),
          });
        } else if (message["subtype"] === "compact_boundary")
          heard({
            type: "item",
            key: String(message["uuid"]),
            under: null,
            state: "done",
            body: { kind: "compacted" },
          });
        return;
      case "stream_event": {
        const event = message["event"] as Record<string, any>;
        if (event["type"] === "message_start") {
          wake();
          const { id, model: by } = event["message"] as { id: string; model: string };
          writing.set(under, { message: id, part: 0, model: by });
        } else if (event["type"] === "message_delta") {
          const at = writing.get(under);
          if (at?.model !== undefined) used(at.message, at.model, event["usage"]);
        } else if (event["type"] === "content_block_start") {
          const at = writing.get(under);
          if (at !== undefined) at.part = Number(event["index"]);
        } else if (event["type"] === "content_block_delta") {
          const at = writing.get(under);
          const delta = event["delta"] as Record<string, any>;
          const words = delta["text"] ?? delta["thinking"];
          if (at !== undefined && typeof words === "string" && words !== "")
            heard({
              type: "more",
              key: `${at.message}:${at.part}`,
              under,
              kind: delta["type"] === "text_delta" ? "words" : "thought",
              text: words,
            });
        }
        return;
      }
      case "assistant": {
        wake();
        if (under === null) {
          lastSaid = String(message["uuid"]);
          fault = (message["error"] as string | undefined) ?? null;
        }
        const id = String(message["message"].id);
        used(id, String(message["message"].model), message["message"].usage);
        if (under === null) holds(message["message"].usage);
        for (const part of message["message"].content as ReadonlyArray<Record<string, any>>) {
          const at = writing.get(under);
          // A helper's messages come whole, so their parts are counted here.
          const place = at?.message === id ? at : { message: id, part: 0 };
          onPart(`${id}:${place.part}`, under, part);
          if (at !== place) writing.set(under, { message: id, part: place.part + 1 });
        }
        return;
      }
      case "user": {
        if (message["isReplay"] === true) {
          waiting.delete(String(message["uuid"]));
          return;
        }
        const content = message["message"]?.content;
        if (!Array.isArray(content)) return;
        for (const part of content as ReadonlyArray<Record<string, any>>) {
          if (part["type"] !== "tool_result") continue;
          const key = String(part["tool_use_id"]);
          const tool = tools.get(key);
          if (tool === undefined || tool.name === "AskUserQuestion") continue;
          tools.delete(key);
          const result = message["tool_use_result"] as Record<string, any> | string | undefined;
          heard({
            type: "item",
            key,
            under: tool.under,
            state: part["is_error"] === true ? "failed" : "done",
            body: toolItem(tool.name, tool.input, {
              output: text(part["content"]),
              result: typeof result === "object" ? result : undefined,
            }),
          });
        }
        return;
      }
      case "result": {
        if (waiting.size > 0 && !stopping) return;
        working = false;
        told = new Map();
        const window = Number(message["modelUsage"]?.[model]?.contextWindow ?? 0);
        if (holding > 0 && window > 0) heard({ type: "full", used: holding, window });
        const words = String(message["result"] ?? message["errors"]?.join("\n") ?? "");
        const how = stopping ? "stopped" : message["is_error"] === true ? "failed" : "done";
        stopping = false;
        const code = fault;
        fault = null;
        heard({
          type: "ended",
          how,
          // Only a failed answer ends in the words of a fault. Those of a finished one are its own.
          reason:
            how === "failed" ? reasonOfFault(code, message["api_error_status"], words) : "person",
          words: how === "failed" ? words : "",
          at: how === "done" ? lastSaid : null,
        });
        return;
      }
    }
  };

  const env = {
    ...Object.fromEntries(Object.entries(input.env).filter(([key]) => !INHERITED.test(key))),
    // Its commands ask the door below, so the person's own hook need not ask again.
    INTERFUSION_DOOR_INSIDE: "1",
    ...speaks(input.tools),
  };
  const program = new LineProgram({
    command: "claude",
    args: [
      "-p",
      "--input-format=stream-json",
      "--output-format=stream-json",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--permission-prompt-tool=stdio",
      `--permission-mode=${MODE[access]}`,
      ...(access === "full-access" ? ["--allow-dangerously-skip-permissions"] : []),
      `--model=${model}`,
      ...(effort === null ? [] : [`--effort=${effort}`]),
      ...(input.native === null ? [] : [`--resume=${input.native}`]),
      ...(input.at === null ? [] : [`--resume-session-at=${input.at}`, "--fork-session"]),
      ...(input.tools.given.guesses ? ["--prompt-suggestions=true"] : []),
      `--add-dir=${input.files}`,
      `--mcp-config=${JSON.stringify({
        mcpServers: Object.fromEntries(
          ["", ...input.tools.given.servers].map((name) => [
            name || "interfusion",
            {
              type: "http",
              url: name === "" ? input.tools.url : `${input.tools.url}/${name}`,
              headers: { Authorization: `Bearer \${${TOOLS_KEY}}` },
            },
          ]),
        ),
      })}`,
      ...(input.tools.given.skillsOff.length === 0
        ? []
        : [
            `--settings=${JSON.stringify({
              skillOverrides: Object.fromEntries(
                input.tools.given.skillsOff.map((name) => [name, "off"]),
              ),
            })}`,
          ]),
      // What an agent may do with them is Interfusion's own rule, asked on every call.
      "--allowedTools=mcp__interfusion",
    ],
    folder: input.folder,
    env,
    line: onLine,
    gone: (words) => heard({ type: "exit", words }),
  });
  send({
    subtype: "initialize",
    hooks: { PreToolUse: [{ matcher: ASKED, hookCallbackIds: ["before"] }] },
  });

  return {
    fits: (maker, next) =>
      effortOf(maker) === effort && (next !== "full-access" || input.access === "full-access"),
    send: async (next) => {
      // Read at once, so a message sent after this one cannot overtake it.
      const images = next.images.map(({ path, type }) => ({
        type: "image",
        source: {
          type: "base64",
          media_type: type,
          data: NodeFS.readFileSync(path).toString("base64"),
        },
      }));
      if (next.maker.model !== model)
        send({ subtype: "set_model", model: (model = next.maker.model) });
      if (next.access !== access)
        send({ subtype: "set_permission_mode", mode: MODE[(access = next.access)] });
      const uuid = NodeCrypto.randomUUID();
      const words = [...unread, next.text].join("\n\n");
      unread = [];
      waiting.set(uuid, words);
      working = true;
      program.say({
        type: "user",
        uuid,
        session_id: "",
        parent_tool_use_id: null,
        message: { role: "user", content: [...images, { type: "text", text: words }] },
      });
    },
    stop: async () => {
      stopping = true;
      // Left there, they would start a new answer right after the stop.
      for (const [uuid, words] of waiting) {
        send({ subtype: "cancel_async_message", message_uuid: uuid });
        unread.push(words);
      }
      waiting.clear();
      send({ subtype: "interrupt" });
    },
    answer: (key: string, answer: Answer) => {
      const ask = asks.get(key);
      if (ask === undefined) throw new Error(`Claude no longer waits for ${key}.`);
      asks.delete(key);
      if (answer.kind === "no")
        return reply(key, {
          behavior: "deny",
          message: answer.words ?? "The person said no to this step. Go on without it.",
          interrupt: answer.stop,
        });
      if (answer.kind === "yes")
        return reply(key, {
          behavior: "allow",
          updatedInput: ask.input,
          ...(answer.always && ask.suggestions !== undefined
            ? { updatedPermissions: ask.suggestions }
            : {}),
        });
      return reply(key, {
        behavior: "allow",
        updatedInput: {
          ...ask.input,
          answers: Object.fromEntries(
            Object.entries(answer.answers).map(([id, picked]) => [id, picked.join(", ")]),
          ),
        },
      });
    },
    idle: async () => !working && jobs === 0,
    pid: program.pid,
    close: () => program.close(),
  };
}
