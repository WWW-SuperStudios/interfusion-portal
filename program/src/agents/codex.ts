/**
 * Codex, through the person's own `codex app-server`: JSON-RPC, one message a line. The program
 * signs in, stores its chats and applies its settings itself; this only talks to it.
 */
import type { Access, Answer, EndReason, FileEdit, ItemState, Maker } from "../model.ts";
import {
  AgentFault,
  type AgentItem,
  type AgentSession,
  countPatch,
  LineProgram,
  reasonOf,
  type StartInput,
  speaks,
  TOOLS_KEY,
} from "./agent.ts";
import { codexHeard } from "./limits.ts";
import { doorArgs, hookRuns, openDoor } from "./codexDoor.ts";
import { called } from "./called.ts";

const GUESS =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.";
const POLICY: Record<
  Access,
  { approvalPolicy: unknown; approvalsReviewer: string; sandboxPolicy: Record<string, unknown> }
> = {
  "approval-required": {
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "readOnly", networkAccess: false },
  },
  "auto-accept-edits": {
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "workspaceWrite" },
  },
  auto: {
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandboxPolicy: { type: "workspaceWrite" },
  },
  "full-access": {
    // `never` would also refuse browser and app requests before anybody sees them.
    approvalPolicy: {
      granular: {
        mcp_elicitations: true,
        request_permissions: false,
        rules: false,
        sandbox_approval: false,
        skill_approval: false,
      },
    },
    approvalsReviewer: "user",
    sandboxPolicy: { type: "dangerFullAccess" },
  },
};

/** Conversations whose program is closing. Codex lets only one program at a time hold each. */
const closing = new Map<string, Promise<void>>();

/** What a tool would be sent, for the person to read before they say yes. */
const sentWith = (params: unknown): string | null =>
  params === undefined || params === null || JSON.stringify(params) === "{}"
    ? null
    : JSON.stringify(params);

const option = (maker: Maker, ...ids: ReadonlyArray<string>): string | null => {
  const value = maker.options?.find((one) => ids.includes(one.id))?.value;
  return typeof value === "string" ? value : null;
};

const REASON: Record<string, EndReason> = {
  usageLimitExceeded: "limit",
  rateLimitExceeded: "limit",
  apiKeySpendLimitExceeded: "limit",
  projectSpendLimitExceeded: "limit",
  organizationSpendLimitExceeded: "limit",
  unauthorized: "signed-out",
  httpConnectionFailed: "no-internet",
  responseStreamConnectionFailed: "no-internet",
  responseStreamDisconnected: "no-internet",
  cyberPolicy: "refused",
  bioPolicy: "refused",
  misalignmentPolicyViolation: "refused",
};
function reasonOfError(error: Record<string, any>): EndReason {
  const info = error["codexErrorInfo"] as string | Record<string, unknown> | null;
  const code = typeof info === "string" ? info : info === null ? "" : Object.keys(info ?? {})[0];
  return REASON[code ?? ""] ?? reasonOf(String(error["message"]));
}

const fileOf = (change: Record<string, any>): FileEdit => {
  const kind = change["kind"] as { type: "add" | "delete" | "update"; move_path?: string | null };
  const diff = String(change["diff"] ?? "");
  // A new or deleted file comes as its bare text, not as a patch.
  const lines = diff.replace(/\n$/, "").split("\n").length;
  const counts =
    diff === ""
      ? { added: 0, removed: 0 }
      : kind.type === "update" || diff.startsWith("@@")
        ? countPatch(diff)
        : { added: kind.type === "add" ? lines : 0, removed: kind.type === "delete" ? lines : 0 };
  const path = String(change["path"]);
  return kind.move_path
    ? { path: kind.move_path, from: path, change: "update", diff, ...counts }
    : { path, change: kind.type, diff, ...counts };
};

const STATE: Record<string, ItemState> = {
  inProgress: "working",
  completed: "done",
  failed: "failed",
  declined: "stopped",
  interrupted: "stopped",
};

/** A Codex item in the core's words, or null for one that shows nothing. */
function itemOf(item: Record<string, any>, wrote: string | undefined): AgentItem | null {
  switch (item["type"]) {
    case "agentMessage":
      return { kind: "words", text: String(item["text"]), last: item["phase"] === "final_answer" };
    case "reasoning": {
      const words = [...(item["summary"] ?? []), ...(item["content"] ?? [])].join("\n\n");
      return words.trim() === "" ? null : { kind: "thought", text: words };
    }
    case "commandExecution": {
      const actions = (item["commandActions"] ?? []) as ReadonlyArray<Record<string, any>>;
      const [only] = actions;
      if (actions.length === 1 && only?.["type"] === "search" && only["query"])
        return { kind: "find", pattern: String(only["query"]), files: [] };
      return {
        kind: "command",
        command: wrote ?? String(only?.["command"] ?? item["command"]),
        title: null,
        output: String(item["aggregatedOutput"] ?? ""),
        exit: (item["exitCode"] as number | null) ?? null,
      };
    }
    case "fileChange":
      return {
        kind: "edit",
        files: ((item["changes"] ?? []) as ReadonlyArray<Record<string, any>>).map(fileOf),
      };
    case "webSearch":
      return { kind: "web", queries: [String(item["query"] ?? "")] };
    case "mcpToolCall":
      return {
        kind: "tool",
        ...called({
          name: `${String(item["server"])}.${String(item["tool"])}`,
          input: item["arguments"],
        }),
        output: item["error"]
          ? String(item["error"].message)
          : ((item["result"]?.content ?? []) as ReadonlyArray<{ text?: string }>)
              .map((part) => part.text ?? "")
              .join("\n"),
      };
    case "contextCompaction":
      return { kind: "compacted" };
    case "userMessage":
    case "hookPrompt":
      return null;
    default:
      return { kind: "tool", name: String(item["type"]), input: item, output: "" };
  }
}

const MORE = {
  "item/agentMessage/delta": "words",
  "item/reasoning/summaryTextDelta": "thought",
  "item/reasoning/textDelta": "thought",
  "item/commandExecution/outputDelta": "output",
} as const;

type Waiting = {
  readonly method: string;
  readonly params: Record<string, any>;
  readonly id: unknown;
};

export function startCodex(input: StartInput): AgentSession {
  const { heard } = input;
  let count = 0;
  let turn: string | null = null;
  /** The turn being started, until Codex gives its id. */
  let starting: Promise<void> = Promise.resolve();
  /** Whether the turn that starts next was asked for here, and not begun by Codex itself. */
  let asked = false;
  let { model } = input.maker;
  let { access, native } = input;
  /** The running total of each thread, its helpers' too: the same one again is no new answer. */
  const totals = new Map<string, number>();
  const calls = new Map<number, { ok: (result: any) => void; no: (error: Error) => void }>();
  const asks = new Map<string, Waiting>();
  /** Commands as the agent wrote them, before the door put its own around them. */
  const written = new Map<string, string>();
  /** What the door asks the person. Codex knows nothing of these. */
  const doorAsks = new Map<string, (yes: boolean) => void>();
  const { door, open } = openDoor({
    env: input.env,
    before: input.before,
    wrote: (id, command) => void written.set(id, command),
    ask: (id, command, reason) =>
      new Promise((resolve) => {
        const key = `door:${id}`;
        doorAsks.set(key, resolve);
        heard({
          type: "item",
          key,
          under: null,
          state: "waiting",
          body: { kind: "approve", what: "command", prompt: command, reason },
        });
      }),
  });
  /** A question whose command will not run any more. */
  const dropAsks = () => {
    for (const [key, resolve] of doorAsks) {
      resolve(false);
      heard({ type: "ask-gone", key });
    }
    doorAsks.clear();
  };

  const call = (method: string, params: Record<string, unknown>) =>
    new Promise<any>((ok, no) => {
      const id = ++count;
      calls.set(id, { ok, no });
      program.say({ id, method, params });
    });

  const onAsk = (id: unknown, method: string, params: Record<string, any>) => {
    const key = `ask:${String(params["itemId"] ?? id)}:${String(params["approvalId"] ?? id)}`;
    if (method === "item/tool/requestUserInput") {
      asks.set(key, { id, method, params });
      heard({
        type: "item",
        key,
        under: null,
        state: "waiting",
        body: {
          kind: "ask",
          questions: (params["questions"] as ReadonlyArray<Record<string, any>>).map((one) => ({
            id: String(one["id"]),
            header: String(one["header"]),
            question: String(one["question"]),
            many: false,
            options: one["options"] ?? [],
          })),
        },
      });
      return;
    }
    // How Codex asks whether it may use a tool, and how a tool asks for something itself.
    const toolAsks = method === "mcpServer/elicitation/request";
    if (toolAsks) {
      const { mode, requestedSchema } = params;
      if (mode === "url" || Object.keys(requestedSchema?.properties ?? {}).length > 0)
        return program.say({ id, result: { action: "cancel" } });
      if (access === "full-access")
        return program.say({ id, result: { action: "accept", content: {} } });
    }
    const what =
      method === "item/commandExecution/requestApproval"
        ? "command"
        : method === "item/fileChange/requestApproval"
          ? "edit"
          : toolAsks || method === "item/permissions/requestApproval"
            ? "other"
            : null;
    if (what === null) {
      // Codex waits for an answer to every request; one nothing here knows is refused by name.
      program.say({
        id,
        error: { code: -32601, message: `Interfusion has no answer for ${method}.` },
      });
      return;
    }
    asks.set(key, { id, method, params });
    const actions = params["commandActions"] as ReadonlyArray<{ command?: string }> | undefined;
    heard({
      type: "item",
      key,
      under: null,
      state: "waiting",
      body: {
        kind: "approve",
        what,
        prompt:
          what === "command"
            ? String(actions?.[0]?.command ?? params["command"] ?? "A command")
            : what === "edit"
              ? `Change files${params["grantRoot"] ? ` in ${String(params["grantRoot"])}` : ""}`
              : toolAsks
                ? String(params["message"])
                : `More access: ${JSON.stringify(params["permissions"])}`,
        reason: toolAsks
          ? sentWith(params["_meta"]?.tool_params)
          : ((params["reason"] as string | null) ?? null),
      },
    });
  };

  const onLine = (message: Record<string, any>) => {
    const method = message["method"] as string | undefined;
    if (method === undefined) {
      const waiting = calls.get(message["id"] as number);
      calls.delete(message["id"] as number);
      if (message["error"]) waiting?.no(new AgentFault(String(message["error"].message)));
      else waiting?.ok(message["result"]);
      return;
    }
    const params = (message["params"] ?? {}) as Record<string, any>;
    if (message["id"] !== undefined) return onAsk(message["id"], method, params);
    if (method in MORE) {
      heard({
        type: "more",
        key: String(params["itemId"]),
        under: null,
        kind: MORE[method as keyof typeof MORE],
        text: String(params["delta"]),
      });
      return;
    }
    switch (method) {
      case "turn/started":
        turn = String(params["turn"].id);
        if (!asked) heard({ type: "began" });
        asked = false;
        return;
      case "item/started":
      case "item/completed": {
        const item = params["item"] as Record<string, any>;
        const body = itemOf(item, written.get(String(item["id"])));
        if (body === null) return;
        const done = method === "item/completed";
        heard({
          type: "item",
          key: String(item["id"]),
          under: null,
          state: STATE[String(item["status"])] ?? (done ? "done" : "working"),
          body,
        });
        return;
      }
      case "turn/plan/updated":
        heard({
          type: "item",
          key: `plan:${String(params["turnId"])}`,
          under: null,
          state: "working",
          body: {
            kind: "todo",
            steps: (params["plan"] as ReadonlyArray<{ step: string; status: string }>).map(
              (step) => ({
                text: step.step,
                state:
                  step.status === "completed"
                    ? "done"
                    : step.status === "inProgress"
                      ? "working"
                      : "pending",
              }),
            ),
          },
        });
        return;
      case "thread/tokenUsage/updated": {
        const { threadId, tokenUsage } = params as {
          readonly threadId: string;
          readonly tokenUsage: Readonly<Record<"total" | "last", Record<string, number>>> & {
            readonly modelContextWindow?: number | null;
          };
        };
        const { total, last } = tokenUsage;
        const known = totals.get(threadId) === total["totalTokens"];
        totals.set(threadId, total["totalTokens"]!);
        // Outside a turn it only says again what earlier ones took.
        if (known || turn === null) return;
        const [cached, written] = [
          last["cachedInputTokens"] ?? 0,
          last["cacheWriteInputTokens"] ?? 0,
        ];
        const tokens = {
          // Codex counts the cached part in its input too.
          fresh: Math.max(0, last["inputTokens"]! - cached - written),
          cached,
          written,
          hour: 0,
          output: last["outputTokens"]!,
        };
        heard({ type: "used", model, tokens });
        // Its helpers have a mind of their own.
        if (threadId === native)
          heard({
            type: "full",
            used: last["totalTokens"]!,
            window: tokenUsage.modelContextWindow ?? null,
          });
        return;
      }
      case "account/rateLimits/updated": {
        const said = codexHeard(params["rateLimits"]);
        if (said !== null) heard({ type: "limits", said });
        return;
      }
      case "serverRequest/resolved":
        for (const [key, ask] of asks)
          if (ask.id === params["requestId"]) {
            asks.delete(key);
            heard({ type: "ask-gone", key });
          }
        return;
      case "turn/completed": {
        turn = null;
        dropAsks();
        written.clear();
        const { id, status, error } = params["turn"] as {
          id: string;
          status: string;
          error: Record<string, any> | null;
        };
        heard({
          type: "ended",
          how: status === "failed" ? "failed" : status === "interrupted" ? "stopped" : "done",
          reason: error === null ? "person" : reasonOfError(error),
          words: error === null ? "" : String(error["message"]),
          at: status === "completed" ? id : null,
        });
        if (status === "completed" && input.tools.given.guesses) guess(id);
        return;
      }
    }
  };
  /** Asks for the person's next message beside the chat, which stays as it is. */
  const guess = (expectedTurnId: string) =>
    void call("thread/sample", {
      threadId: native,
      expectedTurnId,
      prompt: GUESS,
      effort: "low",
    }).then(
      ({ text }) => heard({ type: "guess", words: String(text ?? "").trim() }),
      // It is refused once the person wrote on, and then there is nothing left to guess.
      () => heard({ type: "guess", words: "" }),
    );

  const program = new LineProgram({
    command: "codex",
    args: [
      ...["", ...input.tools.given.servers].flatMap((name) => {
        const server = `-cmcp_servers.${name || "interfusion"}`;
        return [
          `${server}.url="${input.tools.url}${name === "" ? "" : `/${name}`}"`,
          `${server}.bearer_token_env_var="${TOOLS_KEY}"`,
          // A tool may wait for the person or for long work: Codex itself would give up early.
          `${server}.tool_timeout_sec=86400`,
        ];
      }),
      // What an agent may do with them is Interfusion's own rule, asked on every call.
      '-cmcp_servers.interfusion.default_tools_approval_mode="approve"',
      // A login shell would read the person's profile again and lose the PATH it is given here.
      "-callow_login_shell=false",
      ...doorArgs(),
      "app-server",
    ],
    folder: input.folder,
    env: { ...input.env, ...speaks(input.tools), ...door.env },
    line: onLine,
    gone: (words) => {
      const fault = new AgentFault(words === "" ? "Codex was closed." : words);
      for (const { no } of calls.values()) no(fault);
      calls.clear();
      door.close();
      dropAsks();
      heard({ type: "exit", words });
    },
  });

  // The core sends in the same step it opens, so that send is what hears a failed start.
  const ready = (async () => {
    await open;
    await call("initialize", {
      clientInfo: { name: "interfusion", title: "Interfusion", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    });
    program.say({ method: "initialized" });
    if (!hookRuns(await call("hooks/list", { cwds: [input.folder] })))
      throw new AgentFault(
        "Codex would run commands without asking Interfusion, so it was not started. Send your message again; if it stays, update Interfusion.",
      );
    if (input.native !== null) await closing.get(input.native);
    const how = input.native === null ? "start" : input.at === null ? "resume" : "fork";
    // Ours would take the place of the person's own words from their settings, so both go along.
    const { config } = await call("config/read", { cwd: input.folder, includeLayers: false });
    const { thread } = await call(`thread/${how}`, {
      cwd: input.folder,
      developerInstructions: [config.developer_instructions, input.tools.guide]
        .filter(Boolean)
        .join("\n\n"),
      // Read beside the person's own settings, so what they switched off there stays off.
      config: {
        skills: {
          config: input.tools.given.skillsOff.map((name) => ({ name, enabled: false })),
        },
      },
      ...(input.native === null ? {} : { threadId: input.native, excludeTurns: true }),
      ...(input.at === null ? {} : { lastTurnId: input.at }),
    });
    native = String(thread.id);
    heard({ type: "session", native });
    return native;
  })();

  return {
    fits: () => true,
    send: async (next) => {
      const threadId = await ready;
      const words = [
        ...next.images.map(({ path }) => ({ type: "localImage", path })),
        { type: "text", text: next.text, text_elements: [] },
      ];
      await starting;
      if (turn !== null) {
        await call("turn/steer", { threadId, expectedTurnId: turn, input: words });
        return;
      }
      asked = true;
      access = next.access;
      const started = call("turn/start", {
        threadId,
        input: words,
        cwd: input.folder,
        model: (model = next.maker.model),
        effort: option(next.maker, "effort", "reasoningEffort"),
        serviceTier: option(next.maker, "serviceTier"),
        ...POLICY[next.access],
      });
      // One that ended before its start was answered stays ended.
      starting = started.then(
        () => {},
        () => {
          asked = false;
        },
      );
      await started;
    },
    stop: async () => {
      const threadId = await ready;
      await starting;
      if (turn !== null) await call("turn/interrupt", { threadId, turnId: turn });
    },
    answer: (key: string, answer: Answer) => {
      const toDoor = doorAsks.get(key);
      if (toDoor !== undefined) {
        doorAsks.delete(key);
        return toDoor(answer.kind === "yes");
      }
      const ask = asks.get(key);
      if (ask === undefined) throw new Error(`Codex no longer waits for ${key}.`);
      asks.delete(key);
      const result = (value: unknown) => program.say({ id: ask.id, result: value });
      if (answer.kind === "answers")
        return result({
          answers: Object.fromEntries(
            Object.entries(answer.answers).map(([id, answers]) => [id, { answers }]),
          ),
        });
      if (ask.method === "mcpServer/elicitation/request")
        return result({
          action: answer.kind === "yes" ? "accept" : answer.stop ? "cancel" : "decline",
          content: answer.kind === "yes" ? {} : null,
          ...(answer.kind === "yes" && answer.always ? { _meta: { persist: "session" } } : {}),
        });
      if (ask.method === "item/permissions/requestApproval")
        return result({
          permissions: answer.kind === "yes" ? ask.params["permissions"] : {},
          scope: answer.kind === "yes" && answer.always ? "session" : "turn",
        });
      return result({
        decision:
          answer.kind === "yes"
            ? answer.always
              ? "acceptForSession"
              : "accept"
            : answer.stop
              ? "cancel"
              : "decline",
      });
    },
    idle: async () => {
      if (turn !== null || asked) return false;
      const running = await call("thread/backgroundTerminals/list", { threadId: await ready });
      return (running["data"] as ReadonlyArray<unknown>).length === 0;
    },
    feedback: async (words) => {
      const { threadId } = await call("feedback/upload", {
        classification: "bug",
        includeLogs: true,
        threadId: await ready,
        ...(words === null ? {} : { reason: words }),
      });
      return String(threadId);
    },
    pid: program.pid,
    close: () => {
      const held = native;
      if (held !== null) {
        const over = program.ended.then(() => {
          if (closing.get(held) === over) closing.delete(held);
        });
        closing.set(held, over);
      }
      program.close();
    },
  };
}
