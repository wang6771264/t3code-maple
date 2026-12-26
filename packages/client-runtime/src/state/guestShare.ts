import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig, ServerDirectEndpoint } from "@t3tools/contracts/server";

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect or, at the server itself, on the owner's network, so a
 * policy that turns Connect off hides sharing only where no direct endpoint can serve them.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
        readonly directEndpoints?: ReadonlyArray<ServerDirectEndpoint>;
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    (config.directEndpoints?.some((endpoint) => endpoint.kind === "lan") === true ||
      managedCapabilityDenial(config.managedPolicy, "connect") === undefined)
  );
}
