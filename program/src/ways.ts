/**
 * The ways from one computer to another. All are tried at once and the first that answers is used,
 * so nobody chooses one. A relay would be one more kind of address here, and a dialler for it in
 * `link.ts`; there is none.
 */
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import type { PortalFault, PortalWay } from "../lib/contracts/portal.ts";

const nets = (...all: ReadonlyArray<readonly [address: string, bits: number]>) => {
  const list = new NodeNet.BlockList();
  for (const [address, bits] of all)
    list.addSubnet(address, bits, address.includes(":") ? "ipv6" : "ipv4");
  return list;
};
/** What Tailscale gives its own computers, of both kinds. */
const TAILSCALE = nets(["100.64.0.0", 10], ["fd7a:115c:a1e0::", 48]);
const PRIVATE = nets(
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
  ["127.0.0.0", 8],
  ["fc00::", 7],
  ["fe80::", 10],
  ["::1", 128],
);

/** `host:port` or `[host]:port` in its two parts. */
export function parts(address: string): { readonly host: string; readonly port: number } {
  const at = address.lastIndexOf(":");
  return {
    host: address.slice(0, at).replace(/^\[|\]$/g, ""),
    port: Number(address.slice(at + 1)),
  };
}
const within = (list: NodeNet.BlockList, host: string) => {
  const plain = host.replace(/^::ffff:(?=\d+\.)/, "");
  const kind = NodeNet.isIP(plain);
  return kind !== 0 && list.check(plain, kind === 6 ? "ipv6" : "ipv4");
};

export const wayOf = (host: string): PortalWay =>
  within(TAILSCALE, host) || host.endsWith(".ts.net")
    ? "tailscale"
    : within(PRIVATE, host) || !host.includes(".") || host.endsWith(".local")
      ? NodeNet.isIPv6(host) && !within(PRIVATE, host)
        ? "address"
        : "network"
      : "address";

/** What a way is called where a person reads it. */
export const WAYS: Record<PortalWay, string> = {
  network: "the same network",
  tailscale: "Tailscale",
  address: "its public address",
};

/** Whether that address is in a network this computer is in too. */
const beside = (host: string): boolean =>
  Object.values(NodeOS.networkInterfaces())
    .flatMap((all) => all ?? [])
    .some(({ address, cidr, internal, family }) => {
      if (internal || cidr === null || cidr === undefined) return false;
      const list = new NodeNet.BlockList();
      const kind = family === "IPv6" ? "ipv6" : "ipv4";
      list.addSubnet(address, Number(cidr.split("/")[1]), kind);
      return NodeNet.isIP(host) !== 0 && list.check(host, NodeNet.isIPv6(host) ? "ipv6" : "ipv4");
    });

/** Why a try at an address failed, as the system names it. */
export interface Tried {
  readonly address: string;
  readonly code: string;
}

/** What to say when no way led there: which were tried, what that means, and the one next step. */
export function unreached(name: string, tried: ReadonlyArray<Tried>): PortalFault {
  const hosts = tried.map(({ address, code }) => ({ ...parts(address), code }));
  // It answered, and refused the key this computer has.
  if (hosts.some(({ code }) => /SSL|TLS/.test(code)))
    return {
      words: `${name} does not know this computer any more: it was removed there.`,
      next: "Remove it here too, or add it again with a new invitation.",
    };
  if (hosts.some(({ code }) => code === "ECONNREFUSED"))
    return {
      words: `${name} is there, but Portal does not answer on it. It does not run now, or this computer was removed there.`,
      next: `Start Interfusion or Portal on ${name}, then go on here.`,
    };
  const ways = [...new Set(hosts.map(({ host }) => wayOf(host)))];
  const said = new Intl.ListFormat("en", { type: "disjunction" }).format(
    ways.map((way) => WAYS[way]),
  );
  const apart = hosts.some(({ host }) => wayOf(host) === "network" && beside(host));
  if (apart)
    return {
      words: `${name} is in this network, but the network does not let its devices reach each other, as in many guest, hotel and company networks.`,
      next: "Use Tailscale on both, or another network.",
    };
  return {
    words: `${name} did not answer over ${said}. It may be asleep, or in another network.`,
    next: ways.includes("tailscale")
      ? `Wake ${name} and look that Tailscale is on there.`
      : `Bring both into one network, or use Tailscale on both.`,
  };
}
