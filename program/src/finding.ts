/** How a computer that wants to join finds the one that is being added to. Nothing is pasted. */
import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";

import { helloIn } from "./answers.ts";
import type { Hello } from "./joining.ts";
import { ask, json, strangerAt } from "./link.ts";
import { Refused } from "./refused.ts";

export interface Near {
  readonly hello: Hello;
  readonly address: string;
}

const GROUP = "239.255.41.73";
const CALL = "interfusion: who can I join?";
/** How long to listen for answers on the same network. They come within a few milliseconds. */
// Computers on the same network answer within milliseconds, and nothing says that the last one did.
const LISTEN_MS = 1_200;
/** On a Mac the command is inside the app. */
const TAILSCALE = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

/** Answers whoever asks on this network, until it is closed. */
export function found(port: number, me: () => Hello): Promise<{ readonly close: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = NodeDgram.createSocket({ type: "udp4", reuseAddr: true });
    socket.once("error", reject);
    socket.on("message", (words, from) => {
      if (words.toString("utf8") !== CALL) return;
      socket.send(JSON.stringify(me()), from.port, from.address);
    });
    socket.bind(port, () => {
      socket.addMembership(GROUP);
      socket.off("error", reject);
      // A network that went away; whoever asks on another one still finds this computer.
      socket.on("error", () => {});
      resolve({ close: () => socket.close() });
    });
  });
}

function onNetwork(port: number): Promise<ReadonlyArray<Near>> {
  return new Promise((resolve, reject) => {
    const socket = NodeDgram.createSocket("udp4");
    const all: Array<Near> = [];
    socket.once("error", reject);
    socket.on("message", (words, from) => {
      try {
        all.push({
          hello: helloIn(from.address, JSON.parse(words.toString("utf8"))),
          address: from.address,
        });
      } catch (error) {
        // Anybody in this network may answer such a call. What is no computer of ours is none.
        if (!(error instanceof Refused || error instanceof SyntaxError)) throw error;
      }
    });
    socket.send(CALL, port, GROUP, (error) => {
      // Without any network there is nobody near, which is an answer.
      if (error !== null) return void (socket.close(), resolve([]));
      setTimeout(() => (socket.close(), resolve(all)), LISTEN_MS);
    });
  });
}

const tailscale = (command: string) =>
  new Promise<string | null>((resolve) => {
    // Without an answer the other ways are used.
    // One short question to the person's own Tailscale, when they have it.
    NodeChildProcess.execFile(command, ["status", "--json"], { timeout: 5_000 }, (error, said) =>
      resolve(error === null ? said : null),
    );
  });

/** The person's own computers in Tailscale that can be joined now. */
async function inTailscale(port: number): Promise<ReadonlyArray<Near>> {
  let said: string | null = null;
  for (const command of TAILSCALE) said ??= await tailscale(command);
  if (said === null) return [];
  const { Self, Peer } = JSON.parse(said) as {
    readonly Self?: { readonly UserID?: number };
    readonly Peer?: Readonly<
      Record<
        string,
        {
          readonly UserID?: number;
          readonly Online?: boolean;
          readonly TailscaleIPs?: ReadonlyArray<string>;
        }
      >
    > | null;
  };
  const addresses = Object.values(Peer ?? {}).flatMap((one) =>
    one.Online === true && one.UserID === Self?.UserID ? (one.TailscaleIPs ?? []).slice(0, 1) : [],
  );
  const answers = await Promise.allSettled(
    addresses.map(async (address): Promise<Near> => {
      const session = await strangerAt(address, port);
      session.on("error", () => {});
      try {
        const { status, stream } = await ask(session, "GET", "/who");
        if (status !== 200) throw new Error("Nobody can join there now.");
        return { hello: helloIn(address, await json(stream)), address };
      } finally {
        session.destroy();
      }
    }),
  );
  return answers.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
}

/** Every computer that can be joined now, once each, the nearest way first. */
export async function lookFor(port: number, me: string): Promise<ReadonlyArray<Near>> {
  const all = (await Promise.all([onNetwork(port), inTailscale(port)])).flat();
  return all.filter(
    ({ hello }, at) => hello.id !== me && all.findIndex((one) => one.hello.id === hello.id) === at,
  );
}
