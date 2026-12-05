import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { GUEST_MESSAGE_MAX_LENGTH } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";

import { GuestShareService } from "./GuestShareService.ts";
import type { GuestUpload } from "./guestAttachments.ts";
import { guestSessionCookieOptions } from "./http.ts";
import * as GuestHttp from "./http.ts";

it.effect("keeps the guest session cookie off Secure where a network link runs on plain HTTP", () =>
  Effect.gen(function* () {
    const arrived = (headers: Record<string, string>) =>
      HttpServerRequest.fromWeb(
        new Request("http://192.168.1.5:3773/api/guest/redeem", { headers }),
      );
    assert.isFalse(guestSessionCookieOptions(arrived({})).secure);
    assert.isTrue(guestSessionCookieOptions(arrived({ "x-forwarded-proto": "https" })).secure);
  }),
);

// The routes run against a stubbed service: the parse must happen, not the share check.
const submitted: Array<{
  fields: { readonly shareId: string; readonly text: string };
  uploads: ReadonlyArray<GuestUpload>;
}> = [];
const mockService = Layer.mock(GuestShareService, {
  check: () => Effect.void,
  submit: (
    _session: string,
    fields: { readonly shareId: string; readonly text: string },
    uploads: ReadonlyArray<GuestUpload>,
  ) => Effect.sync(() => void submitted.push({ fields, uploads })),
});

it.effect("keeps a JSON file a guest attaches as a file, not a form field", () =>
  Effect.gen(function* () {
    const route = yield* HttpRouter.toHttpEffect(GuestHttp.layer);
    const form = new FormData();
    form.append("shareId", "share-1");
    form.append("text", "");
    form.append("file", new File(['{"a":1}'], "data.json", { type: "application/json" }));
    const response = yield* route.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/api/guest/messages?share=share-1", {
            method: "POST",
            body: form,
          }),
        ),
      ),
      Effect.provide([NodeHttpServer.layerHttpServices, mockService]),
      Effect.scoped,
    );
    assert.equal(response.status, 204);
    assert.deepEqual(
      submitted.at(-1)?.uploads.map((upload) => [upload.name, upload.contentType]),
      [["data.json", "application/json"]],
    );
  }),
);

it.effect("keeps a multi-line form message within the length limit as the guest typed it", () =>
  Effect.gen(function* () {
    const route = yield* HttpRouter.toHttpEffect(GuestHttp.layer);
    // At the limit with LF, over it once each line break is counted as CRLF.
    const lines = Array.from({ length: 50 }, () => "x".repeat(79));
    const text = lines.join("\n").padEnd(GUEST_MESSAGE_MAX_LENGTH, "x");
    const form = new FormData();
    form.append("shareId", "share-1");
    form.append("text", text);
    const response = yield* route.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/api/guest/messages?share=share-1", {
            method: "POST",
            body: form,
          }),
        ),
      ),
      Effect.provide([NodeHttpServer.layerHttpServices, mockService]),
      Effect.scoped,
    );
    assert.equal(response.status, 204);
    assert.strictEqual(submitted.at(-1)?.fields.text, text);
  }),
);
