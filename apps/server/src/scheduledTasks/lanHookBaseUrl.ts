import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  formatHostForUrl,
  isLocalLoopbackHost,
  isSharedAddressSpaceHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

import {
  WINDOWS_HOST_ADAPTER_MAC,
  isPrivateNetworkAddress,
  isVirtualInterface,
} from "../startupAccess.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

/**
 * The base URL a caller on the same network reaches the server at: a wildcard bind
 * resolved to one private IPv4, or a concrete non-loopback bind host. Loopback-only
 * binds reach no other device, so they expose no LAN base.
 */
export function lanHookBaseUrl(input: {
  readonly bindHost: string | undefined;
  readonly port: number;
  readonly interfaces?: NetworkInterfacesMap;
  readonly platform: NodeJS.Platform;
}): string | null {
  const host = input.bindHost === undefined ? undefined : input.bindHost.replace(/^\[|\]$/g, "");
  if (host !== undefined && !isWildcardHost(host)) {
    return isLocalLoopbackHost(host) ? null : `http://${formatHostForUrl(host)}:${input.port}`;
  }

  const platform = input.platform;
  const entries = Object.entries(input.interfaces ?? NodeOS.networkInterfaces()).flatMap(
    ([name, addresses]) => (isVirtualInterface(name, platform) ? [] : (addresses ?? [])),
  );
  // A tailnet or other CGNAT address reaches fewer devices than the LAN one.
  const lanIpv4 = entries
    .filter(
      (entry) =>
        !entry.internal &&
        entry.family === "IPv4" &&
        NodeNet.isIPv4(entry.address) &&
        isPrivateNetworkAddress(entry.address) &&
        !(platform === "win32" && WINDOWS_HOST_ADAPTER_MAC.test(entry.mac)),
    )
    .sort(
      (a, b) =>
        Number(isSharedAddressSpaceHost(a.address)) - Number(isSharedAddressSpaceHost(b.address)),
    );
  const lan = lanIpv4[0];
  return lan === undefined ? null : `http://${formatHostForUrl(lan.address)}:${input.port}`;
}
