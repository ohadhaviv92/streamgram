import { NextFunction, Request, Response } from "express";
import { BlockList, isIP } from "net";
import { networkInterfaces } from "os";

export function normalizePeer(address = ""): string {
  return address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1").split("%")[0];
}

export function isLoopback(address: string): boolean {
  const peer = normalizePeer(address);
  return peer === "::1" || (isIP(peer) === 4 && peer.startsWith("127."));
}

function isPrivate(address: string): boolean {
  if (isIP(address) === 6) return /^f[cd]/i.test(address);
  const parts = address.split(".").map(Number);
  return isIP(address) === 4 && (parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168));
}

export function isLocalPeer(address: string, interfaces = networkInterfaces()): boolean {
  const peer = normalizePeer(address);
  if (isLoopback(peer)) return true;
  if (!isPrivate(peer)) return false;
  return Object.values(interfaces).flat().some((entry) => {
    if (!entry?.cidr || entry.internal) return false;
    const local = normalizePeer(entry.address);
    if (!isPrivate(local) || isIP(local) !== isIP(peer)) return false;
    const subnet = new BlockList();
    subnet.addSubnet(local, Number(entry.cidr.split("/")[1]), isIP(peer) === 4 ? "ipv4" : "ipv6");
    return subnet.check(peer, isIP(peer) === 4 ? "ipv4" : "ipv6");
  });
}

export function isEmbeddedManagementPath(path: string): boolean {
  return path === "/" || path === "/index.html" || /^\/[^/]+\/configure\/?$/i.test(path) ||
    /^\/(admin|auth|setup|settings|name|folders|channels|live-channels|series-channels|telegram-status|invitations|cache|embedded|api)(\/|$)/i.test(path);
}

/** Use the socket address: forwarded headers are not a LAN access boundary. */
export function embeddedAccess(enabled: () => boolean) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (!enabled() || !isEmbeddedManagementPath(request.path)) return next();
    response.setHeader("Cache-Control", "no-store");
    if (!isLocalPeer(request.socket.remoteAddress || "")) {
      response.status(403).json({ message: "Embedded management is available only on the local network" });
      return;
    }
    // A foreign Host must not make DNS rebinding look like a same-origin local page.
    const hostname = request.hostname.replace(/^\[|\]$/g, "");
    const localHost = hostname === "localhost" || isLoopback(hostname) ||
      Object.values(networkInterfaces()).flat().some((entry) => entry && normalizePeer(entry.address) === normalizePeer(hostname));
    if (!localHost || request.get("sec-fetch-site") === "cross-site") {
      response.status(403).json({ message: "Use the device's local address for embedded management" });
      return;
    }
    const origin = request.get("origin");
    if (origin && origin !== `${request.protocol}://${request.get("host")}`) {
      response.status(403).json({ message: "Cross-origin embedded management request rejected" });
      return;
    }
    next();
  };
}
