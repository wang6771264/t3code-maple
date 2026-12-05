import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest } from "./guestShareAvailability";

describe("mobile guest sharing availability", () => {
  it("requires permission and the beta, and respects the environment's Connect policy", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: {
          organization: "Example",
          lockedSettings: [],
          limits: { connect: false },
        },
      }),
    ).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: { organization: "Example", lockedSettings: [] },
      }),
    ).toBe(true);
  });

  it("offers network links where a Connect policy still leaves the server reachable", () => {
    const denied = {
      settings: { guestSharingEnabled: true },
      managedPolicy: { organization: "Example", lockedSettings: [], limits: { connect: false } },
    };
    expect(canShareWithGuest(true, { ...denied, directEndpoints: [] })).toBe(false);
    expect(canShareWithGuest(true, { ...denied, directEndpoints: undefined })).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...denied,
        directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.5:3773/" }],
      }),
    ).toBe(true);
  });
});
