import {
  managedCapabilityDenial,
  type ServerConfig,
  type ServerDirectEndpoint,
} from "@t3tools/contracts";

// Guests arrive through T3 Connect or, at the server itself, on the owner's network. A policy
// that turns Connect off leaves only the second, so it hides sharing where that cannot work.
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
