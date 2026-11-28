import type { ScheduledTaskWebhookEndpoint } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface WebhookAddress {
  readonly address: string;
  readonly copyable: boolean;
  readonly note: string | null;
}

export function webhookAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  httpBaseUrl: string | null,
  resolve: MFunctionType = mFallback,
): WebhookAddress {
  if (endpoint.url !== null) {
    return { address: endpoint.url, copyable: true, note: null };
  }
  if (httpBaseUrl === null) {
    return {
      address: endpoint.path,
      copyable: false,
      note: resolve(msg("Link this environment to T3 Connect for a public URL.")),
    };
  }
  const url = new URL(endpoint.path, httpBaseUrl);
  return {
    address: url.href,
    copyable: true,
    note: isLocalLoopbackHost(url.hostname)
      ? resolve(
          msg(
            "Only this computer can call this address. Expose this server to your local network for a LAN address, or link T3 Connect for a public URL.",
          ),
        )
      : resolve(
          msg(
            "Works wherever this environment's address is reachable, for example over Tailscale or your own proxy. Link T3 Connect for a public URL.",
          ),
        ),
  };
}

/** The server-resolved LAN address, or null when the server reaches no other device. */
export function webhookLanAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  resolve: MFunctionType = mFallback,
): WebhookAddress | null {
  const lanUrl = endpoint.lanUrl ?? null;
  if (lanUrl === null) return null;
  return {
    address: lanUrl,
    copyable: true,
    note: resolve(
      msg(
        "Only devices on this machine's local network can call this address. It changes when the machine's address changes.",
      ),
    ),
  };
}
