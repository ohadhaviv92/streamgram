import { Request, Response } from "express";
import { networkInterfaces } from "os";
import { embeddedAccess, isEmbeddedManagementPath, isLocalPeer, isLoopback } from "./embedded-access";

const interfaces: ReturnType<typeof networkInterfaces> = {
  lan: [{ address: "192.168.1.12", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "192.168.1.12/24" }],
  v6: [{ address: "fd12:3456::12", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "", internal: false, cidr: "fd12:3456::12/64", scopeid: 0 }],
};

describe("embedded network boundary", () => {
  it.each(["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "192.168.1.90", "fd12:3456::42"])("accepts directly connected local peer %s", (peer) => {
    expect(isLocalPeer(peer, interfaces)).toBe(true);
  });
  it.each(["", "invalid", "8.8.8.8", "192.168.2.90", "10.0.0.5", "fd12:3457::42", "fe80::12", "::ffff:8.8.8.8"])("rejects non-local peer %s", (peer) => {
    expect(isLocalPeer(peer, interfaces)).toBe(false);
  });
  it("does not mistake a LAN peer for loopback", () => expect(isLoopback("192.168.1.2")).toBe(false));
  it.each(["/", "/index.html", "/admin/accounts", "/ADMIN/accounts", "/embedded/addon", "/token/configure", "/settings/backup/restore", "/api"])("protects management path %s", (path) => {
    expect(isEmbeddedManagementPath(path)).toBe(true);
  });
  function run(path: string, peer: string, hostname = "localhost", headers: Record<string, string> = {}, enabled = true) {
    const response = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = { path, hostname, protocol: "http", socket: { remoteAddress: peer }, get: (name: string) => headers[name] ?? (name === "host" ? hostname : undefined) };
    const next = jest.fn();
    embeddedAccess(() => enabled)(request as Request, response as unknown as Response, next);
    return { response, next };
  }
  it("rejects external peers even with forged forwarding headers", () => {
    const { response, next } = run("/setup/initialize", "8.8.8.8", "localhost", { "x-forwarded-for": "127.0.0.1" });
    expect(response.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
  it("permits native loopback discovery with no Origin", () => expect(run("/embedded/addon", "::1").next).toHaveBeenCalled());
  it("rejects foreign origins, cross-site requests, and DNS rebinding hosts", () => {
    expect(run("/embedded/addon", "127.0.0.1", "localhost", { origin: "https://evil.test" }).response.status).toHaveBeenCalledWith(403);
    expect(run("/embedded/addon", "127.0.0.1", "localhost", { "sec-fetch-site": "cross-site" }).response.status).toHaveBeenCalledWith(403);
    expect(run("/embedded/addon", "127.0.0.1", "evil.test").response.status).toHaveBeenCalledWith(403);
  });
  it("leaves standalone and token-based addon traffic available", () => {
    expect(run("/admin/accounts", "8.8.8.8", "host.test", {}, false).next).toHaveBeenCalled();
    for (const path of ["/private/manifest.json", "/private/stream/movie/id.json", "/private/watch/chat/1/2"]) {
      expect(run(path, "8.8.8.8", "host.test").next).toHaveBeenCalled();
    }
  });
});
