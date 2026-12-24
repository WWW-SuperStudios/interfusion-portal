/**
 * What Portal alone answers on this computer: its own command, and the agents that work here for
 * others, whose tools and commands are answered at home.
 */
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type { Commands } from "./commands.ts";
import type { Way } from "./computers.ts";
import { type DoorAsked, doorHere } from "./doorHere.ts";
import type { Home } from "./home.ts";
import type { Keys } from "./keys.ts";
import { json } from "./link.ts";
import type { Machine } from "./machine.ts";
import { Refused } from "./refused.ts";

interface Input {
  readonly home: Home;
  readonly machine: Machine;
  readonly keys: Keys;
  readonly commands: Commands;
  readonly env: Readonly<Record<string, string>>;
  readonly fault: (words: string, cause: unknown) => void;
}

/** One command, answered line by line as it goes. Whoever stops reading ends what only reads. */
export function told(commands: Commands, body: unknown): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]: () => {
      const gone = new AbortController();
      const all = commands.do(body as Readonly<Record<string, unknown>>, gone.signal);
      return {
        next: async () => {
          const { done, value } = await all.next();
          return done === true
            ? { done, value: undefined }
            : { done: false, value: `${JSON.stringify(value)}\n` };
        },
        return: () => {
          gone.abort();
          return Promise.resolve({ done: true as const, value: undefined });
        },
      };
    },
  };
}

export async function serveHere(
  input: Input,
): Promise<{ readonly port: number; readonly close: () => void }> {
  const { home, machine, keys, commands, env, fault } = input;
  const answer = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> => {
    const say = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    const path = new URL(request.url ?? "/", "http://here").pathname;
    const gone = new AbortController();
    response.once("close", () => gone.abort());
    if (path === "/portal" && request.method === "POST") {
      if (keys.check("use", token) === null) return say(401, {});
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      const lines = told(commands, await json(request))[Symbol.asyncIterator]();
      // Also while the next line is still waited for, as with a command that goes on for long.
      gone.signal.addEventListener("abort", () => void lines.return?.());
      for (let one = await lines.next(); one.done !== true; one = await lines.next())
        response.write(one.value);
      return void response.end();
    }
    const chat = keys.chatOf(token);
    if (chat === null || home.homeOf(chat) === null) return say(401, {});
    const ask = async (way: Way, body: unknown) => {
      const said = (await home.home(chat, way, body)) as unknown;
      if (said === null) return void response.writeHead(202).end();
      const no = way === "ops" && typeof said === "object" && "refused" in said;
      say(no ? 409 : 200, said);
    };
    if (path === "/api/ops" && request.method === "GET") return ask("list", null);
    if (request.method !== "POST") return say(404, {});
    const body = await json<Readonly<Record<string, unknown>>>(request);
    if (path === "/mcp") return ask("mcp", body);
    if (path.startsWith("/mcp/"))
      return ask("tool", { tool: decodeURIComponent(path.slice(5)), message: body });
    if (path !== "/api/ops") return say(404, {});
    // A command runs on the computer it was typed on.
    if (!String(body["id"]).startsWith("door.")) return ask("ops", body);
    const job = request.headers["x-interfusion-job"];
    const over = machine.asking(typeof job === "string" ? job : undefined);
    const folder = request.headers["x-interfusion-folder"];
    try {
      const output = await doorHere(machine, body as unknown as DoorAsked, {
        chat,
        env,
        folder: typeof folder === "string" ? decodeURIComponent(folder) : null,
        gone: gone.signal,
      });
      say(200, { output });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      say(409, { refused: error.message });
    } finally {
      over();
    }
  };
  const server = NodeHttp.createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      if (error instanceof Refused) {
        if (!response.headersSent) response.writeHead(409);
        return void response.end(JSON.stringify({ refused: error.message }));
      }
      fault(`${request.method} ${request.url} did not work`, error);
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ broke: (error as Error).message }));
    });
  });
  // An agent's command may wait as long as its work does.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    close: () => {
      server.close();
      // The answer of a command that has just ended goes out first.
      server.closeIdleConnections();
    },
  };
}
