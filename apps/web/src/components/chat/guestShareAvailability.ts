import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";

const reachedOnLan = (config: Pick<ServerConfig, "directEndpoints"> | undefined) =>
  config?.directEndpoints?.some((endpoint) => endpoint.kind === "lan") ?? false;

/**
 * Any of these servers advertises a LAN address a guest can open, so guests need no tunnel.
 * Structural on purpose: settings scopes carry a narrower server config than presentations do.
 */
export const servedOnLan = (
  configs: ReadonlyArray<
    | {
        readonly directEndpoints?: ReadonlyArray<{ readonly kind: string }> | undefined;
      }
    | null
    | undefined
  >,
): boolean =>
  configs.some(
    (config) => config?.directEndpoints?.some((endpoint) => endpoint.kind === "lan") ?? false,
  );

/**
 * Whether this environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect or, at the server itself, on the owner's network. A policy
 * that turns Connect off leaves only the second, so it hides sharing where that cannot work.
 */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const serverConfig = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return (
      get(serverEnvironment.createGuestShare.permissionAtom(environmentId)) &&
      serverConfig?.settings.guestSharingEnabled === true &&
      (reachedOnLan(serverConfig) ||
        managedCapabilityDenial(serverConfig.managedPolicy, "connect") === undefined)
    );
  }).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);
