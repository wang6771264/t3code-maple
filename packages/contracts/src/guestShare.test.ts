import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { GuestRedeemRequest, guestShareReach } from "./guestShare.ts";

const isRedeem = Schema.is(GuestRedeemRequest);

describe("guestShareReach", () => {
  it("tells a link on the owner's network from one through T3 Connect", () => {
    expect(guestShareReach("http://192.168.1.5:3773")).toBe("lan");
    expect(guestShareReach("env.t3.test")).toBe("connect");
  });
});

describe("GuestRedeemRequest", () => {
  it("accepts a one-line name and rejects names that break the attribution line", () => {
    expect(isRedeem({ credential: "invite", name: "Maya Chen" })).toBe(true);
    for (const name of [
      "Maya\nowner",
      "Maya owner",
      "Maya owner",
      "Maya\u0007",
      "Theo\u202E (owner)",
      "Theo\u2066x",
    ]) {
      expect(isRedeem({ credential: "invite", name })).toBe(false);
    }
  });
});
