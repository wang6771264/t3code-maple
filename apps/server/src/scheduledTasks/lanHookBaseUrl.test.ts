import * as NodeOS from "node:os";

import { assert, describe, it } from "vite-plus/test";

import { lanHookBaseUrl } from "./lanHookBaseUrl.ts";

const iface = (
  address: string,
  family: "IPv4" | "IPv6" = "IPv4",
  mac = "aa:bb:cc:dd:ee:ff",
): NodeOS.NetworkInterfaceInfo =>
  family === "IPv6"
    ? { address, netmask: "ffff:ffff::", family, mac, internal: false, scopeid: 0, cidr: null }
    : { address, netmask: "255.255.255.0", family, mac, internal: false, cidr: null };

describe("lanHookBaseUrl", () => {
  it("resolves a private IPv4 for a wildcard bind", () => {
    assert.strictEqual(
      lanHookBaseUrl({
        bindHost: "0.0.0.0",
        port: 3773,
        platform: "linux",
        interfaces: { eth0: [iface("192.168.1.10")] },
      }),
      "http://192.168.1.10:3773",
    );
  });

  it("prefers the LAN address over a tailnet or CGNAT one", () => {
    assert.strictEqual(
      lanHookBaseUrl({
        bindHost: "0.0.0.0",
        port: 80,
        platform: "linux",
        interfaces: {
          tailscale0: [iface("100.101.102.103")],
          eth0: [iface("10.0.0.5")],
        },
      }),
      "http://10.0.0.5:80",
    );
  });

  it("skips loopback, link-local and virtual interfaces", () => {
    assert.strictEqual(
      lanHookBaseUrl({
        bindHost: "::",
        port: 80,
        platform: "linux",
        interfaces: {
          lo: [{ ...iface("127.0.0.1"), internal: true }],
          docker0: [iface("172.17.0.1")],
          eth0: [iface("169.254.9.9")],
          eth1: [iface("fe80::1", "IPv6")],
        },
      }),
      null,
    );
  });

  it("skips Windows host-only adapters", () => {
    assert.strictEqual(
      lanHookBaseUrl({
        bindHost: "0.0.0.0",
        port: 80,
        platform: "win32",
        interfaces: {
          "VirtualBox Host-Only": [iface("192.168.56.1", "IPv4", "0a:00:27:11:22:33")],
        },
      }),
      null,
    );
  });

  it("uses a concrete non-loopback bind host and rejects a loopback one", () => {
    assert.strictEqual(
      lanHookBaseUrl({ bindHost: "192.168.7.7", port: 3773, platform: "linux" }),
      "http://192.168.7.7:3773",
    );
    assert.strictEqual(
      lanHookBaseUrl({ bindHost: "127.0.0.1", port: 3773, platform: "linux" }),
      null,
    );
    assert.strictEqual(
      lanHookBaseUrl({ bindHost: undefined, port: 3773, platform: "linux", interfaces: {} }),
      null,
    );
  });
});
