/**
 * ZenTao's REST API (`api.php/v1`, ZenTao open source 16.5+), reached with the site, account and
 * password saved in Settings. A connection logs in once and keeps the session token, logging in
 * again when the instance rejects it. Lists filter by ZenTao's browse type: the signed-in
 * account's own bugs (`assigntome`, `openedbyme`) or the whole product (`all`, unclosed default).
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { IssueTrackerKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

export const KIND = IssueTrackerKind.make("zentao");
/** The reference instance takes tens of seconds per read; the deadline covers the body too. */
const REQUEST_TIMEOUT = "60 seconds";
export const PAGE = 100;
/** Pages read of a list that only feeds a picker; past it the list is reported truncated. */
export const MAX_PAGES = 5;

const User = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Number)),
  account: Schema.String,
  realname: Schema.optional(Schema.NullOr(Schema.String)),
  avatar: Schema.optional(Schema.NullOr(Schema.String)),
  /** The ids the account may reach, as ZenTao writes them: one comma-separated string. */
  view: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        products: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
export type ZentaoUser = typeof User.Type;

const ActionHistory = Schema.Struct({
  field: Schema.optional(Schema.NullOr(Schema.String)),
  old: Schema.optional(Schema.NullOr(Schema.String)),
  new: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ZentaoActionHistory = typeof ActionHistory.Type;

const BugAction = Schema.Struct({
  id: Schema.Number,
  actor: Schema.optional(Schema.NullOr(Schema.String)),
  action: Schema.optional(Schema.NullOr(Schema.String)),
  date: Schema.optional(Schema.NullOr(Schema.String)),
  comment: Schema.optional(Schema.NullOr(Schema.String)),
  history: Schema.optional(Schema.NullOr(Schema.Array(ActionHistory))),
});
export type ZentaoAction = typeof BugAction.Type;

const Bug = Schema.Struct({
  id: Schema.Number,
  product: Schema.optional(Schema.NullOr(Schema.Number)),
  title: Schema.String,
  severity: Schema.optional(Schema.NullOr(Schema.Number)),
  pri: Schema.optional(Schema.NullOr(Schema.Number)),
  keywords: Schema.optional(Schema.NullOr(Schema.String)),
  steps: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  statusName: Schema.optional(Schema.NullOr(Schema.String)),
  openedBy: Schema.optional(Schema.NullOr(User)),
  openedDate: Schema.optional(Schema.NullOr(Schema.String)),
  assignedTo: Schema.optional(Schema.NullOr(User)),
  assignedDate: Schema.optional(Schema.NullOr(Schema.String)),
  resolvedBy: Schema.optional(Schema.NullOr(User)),
  resolution: Schema.optional(Schema.NullOr(Schema.String)),
  resolvedDate: Schema.optional(Schema.NullOr(Schema.String)),
  closedBy: Schema.optional(Schema.NullOr(User)),
  closedDate: Schema.optional(Schema.NullOr(Schema.String)),
  lastEditedDate: Schema.optional(Schema.NullOr(Schema.String)),
  mailto: Schema.optional(Schema.NullOr(Schema.Array(User))),
  /** Detail reads only: */
  productName: Schema.optional(Schema.NullOr(Schema.String)),
  actions: Schema.optional(Schema.NullOr(Schema.Array(BugAction))),
});
export type ZentaoBug = typeof Bug.Type;

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optional(Schema.NullOr(Schema.String)),
    message: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const Product = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ZentaoProduct = typeof Product.Type;

interface ZentaoConnection {
  readonly origin: string;
  readonly account: string;
  readonly password: string;
}

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/**
 * `zentao.example.com` or any page of the site, as the origin requests go to. Self-hosted
 * instances also serve plain http on a LAN, so the scheme the site names is kept.
 */
export function siteOrigin(site: string): string | null {
  const trimmed = site.trim();
  const named = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = URL.parse(named);
  return url === null || !url.hostname.includes(".") ? null : url.origin;
}

const toConnection = Effect.fn("ZentaoApi.toConnection")(function* (
  operation: string,
  credential: IssueTrackerCredential,
): Effect.fn.Return<ZentaoConnection, IssueTrackerError> {
  const origin = siteOrigin(credential.fields["site"] ?? "");
  const account = credential.fields["account"]?.trim() ?? "";
  if (origin === null) {
    return yield* fail(
      operation,
      "unauthenticated",
      "Enter the Zentao site as zentao.example.com.",
    );
  }
  if (account.length === 0) {
    return yield* fail(operation, "unauthenticated", "Enter the Zentao account name.");
  }
  if (credential.token.trim().length === 0) {
    return yield* fail(operation, "unauthenticated", "Enter the Zentao account's password.");
  }
  return { origin, account, password: credential.token };
});

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export class ZentaoApi extends Context.Service<
  ZentaoApi,
  {
    /** The site bugs are linked on. Fails when ZenTao is not connected. */
    readonly origin: Effect.Effect<string, IssueTrackerError>;
    /** Takes the credential so it can vet a new one before it is stored. */
    readonly viewer: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ZentaoUser, IssueTrackerError>;
    readonly products: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly id: number; readonly name: string; readonly status: string }>,
      IssueTrackerError
    >;
    /**
     * One product by id. The list endpoint omits a project's own shadow products, so this is
     * what turns the viewer's visible ids into bindings.
     */
    readonly product: (
      id: number,
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<
      { readonly id: number; readonly name: string; readonly status: string },
      IssueTrackerError
    >;
    /**
     * One server page of the product's bugs. `status` picks ZenTao's browse type: `all`,
     * `assigntome` and `openedbyme` filter by the signed-in account; without one the list is the
     * unclosed default. `order` names a bug column with `_asc` or `_desc`.
     */
    readonly listBugs: (input: {
      readonly productId: string;
      readonly status?: "all" | "assigntome" | "openedbyme" | undefined;
      readonly order?: string | undefined;
      readonly page: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly bugs: ReadonlyArray<ZentaoBug>; readonly total: number },
      IssueTrackerError
    >;
    /** The bug with its action trail, which is where ZenTao keeps comments and changes. */
    readonly getBug: (key: string) => Effect.Effect<ZentaoBug, IssueTrackerError>;
    readonly users: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ReadonlyArray<ZentaoUser>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-zentao/server/ZentaoApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  /** One minted session per credential pair, shared so concurrent reads log in once. */
  const sessions = yield* Ref.make(new Map<string, Deferred.Deferred<string, IssueTrackerError>>());

  const stored = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Zentao is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => toConnection(operation, credential)),
    );

  const refusal = Effect.fn("ZentaoApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.match(decodeErrorBody(body), {
      onNone: () => undefined,
      onSome: (error) =>
        [error.error, error.message]
          .find((message) => message != null && message.trim().length > 0)
          ?.trim(),
    });
    if (response.status === 429) {
      return yield* fail(operation, "rate-limited", "Zentao's rate limit was reached.", {
        retryAt: retryAt(response.headers["retry-after"], now),
      });
    }
    if (response.status === 401) {
      return yield* fail(operation, "unauthenticated", "Zentao rejected the account or password.");
    }
    if (response.status === 404) {
      return yield* fail(operation, "not-found", said ?? "Zentao has nothing at that address.");
    }
    return yield* fail(
      operation,
      "failed",
      said ??
        (response.status === 403
          ? "This Zentao account is not allowed to do that."
          : `Zentao returned HTTP ${response.status}.`),
    );
  });

  const request = Effect.fn("ZentaoApi.request")(function* (
    operation: string,
    connection: ZentaoConnection,
    input: {
      readonly method: "GET" | "POST";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly token?: string | undefined;
    },
  ): Effect.fn.Return<HttpClientResponse.HttpClientResponse, IssueTrackerError> {
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", "Zentao could not be reached.", { cause });
    return yield* Effect.gen(function* () {
      const base = HttpClientRequest.make(input.method)(`${connection.origin}${input.path}`, {
        urlParams: Object.entries(input.query ?? {}).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, String(value)] as const],
        ),
      }).pipe(HttpClientRequest.acceptJson);
      const signed =
        input.token === undefined
          ? base
          : base.pipe(HttpClientRequest.setHeader("Token", input.token));
      const outgoing =
        input.body === undefined
          ? signed
          : signed.pipe(HttpClientRequest.bodyJsonUnsafe(input.body));
      return yield* httpClient.execute(outgoing).pipe(Effect.mapError(unreachable));
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
    );
  });

  const respond = Effect.fn("ZentaoApi.respond")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError((cause) =>
        fail(operation, "failed", "Zentao returned an unexpected body.", { cause }),
      ),
    );
  });

  const authenticate = Effect.fn("ZentaoApi.authenticate")(function* (
    operation: string,
    connection: ZentaoConnection,
    force: boolean,
  ): Effect.fn.Return<string, IssueTrackerError> {
    const key = `${connection.origin}|${connection.account}|${connection.password}`;
    if (force) {
      yield* Ref.update(sessions, (map) => {
        const next = new Map(map);
        next.delete(key);
        return next;
      });
    }
    const existing = (yield* Ref.get(sessions)).get(key);
    if (existing !== undefined) return yield* Deferred.await(existing);
    // Claim the mint atomically: the loser of the race waits on the winner's session.
    const gate = yield* Deferred.make<string, IssueTrackerError>();
    const claimed = yield* Ref.modify(sessions, (map) => {
      const current = map.get(key);
      if (current !== undefined) return [false, map];
      return [true, new Map(map).set(key, gate)];
    });
    if (!claimed) {
      const winner = yield* Ref.get(sessions).pipe(Effect.map((map) => map.get(key)!));
      return yield* Deferred.await(winner);
    }
    const response = yield* request(operation, connection, {
      method: "POST",
      path: "/api.php/v1/tokens",
      body: { account: connection.account, password: connection.password },
    });
    if (response.status < 200 || response.status >= 300) {
      const error = yield* refusal(operation, response).pipe(Effect.flip);
      // A refused mint leaves the seat empty, so the next read tries again.
      yield* Ref.update(sessions, (map) => {
        const next = new Map(map);
        if (next.get(key) === gate) next.delete(key);
        return next;
      });
      yield* Deferred.fail(gate, error);
      return yield* Deferred.await(gate);
    }
    const { token } = yield* respond(operation, Schema.Struct({ token: Schema.String }), response);
    yield* Deferred.succeed(gate, token);
    return yield* Deferred.await(gate);
  });

  const send = Effect.fn("ZentaoApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    input: {
      readonly method: "GET" | "POST";
      readonly path: string;
      readonly query?: Query;
      readonly credential?: IssueTrackerCredential | undefined;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "zentao.operation": operation });
    const connection =
      input.credential === undefined
        ? yield* stored(operation)
        : yield* toConnection(operation, input.credential);
    const attempt = (token: string) =>
      request(
        operation,
        connection,
        input.query === undefined
          ? { method: input.method, path: input.path, token }
          : { method: input.method, path: input.path, query: input.query, token },
      );
    let response = yield* attempt(yield* authenticate(operation, connection, false));
    if (response.status === 401) {
      // The session expired or the password changed: log in once more and retry.
      response = yield* attempt(yield* authenticate(operation, connection, true));
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* refusal(operation, response);
    }
    return yield* respond(operation, schema, response);
  });

  const paged = Effect.fn("ZentaoApi.paged")(function* <A>(
    read: (page: number) => Effect.Effect<ReadonlyArray<A>, IssueTrackerError>,
  ): Effect.fn.Return<
    { readonly items: ReadonlyArray<A>; readonly truncated: boolean },
    IssueTrackerError
  > {
    const items: A[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = yield* read(page);
      items.push(...batch);
      if (batch.length < PAGE) return { items, truncated: false };
    }
    return { items, truncated: true };
  });

  const viewer: ZentaoApi["Service"]["viewer"] = (credential) =>
    send("viewer", Schema.Struct({ profile: User }), {
      method: "GET",
      path: "/api.php/v1/user",
      credential,
    }).pipe(Effect.map((answer) => answer.profile));

  const products: ZentaoApi["Service"]["products"] = (credential) =>
    paged((page) =>
      send("products", Schema.Struct({ products: Schema.Array(Product) }), {
        method: "GET",
        path: "/api.php/v1/products",
        query: { page, limit: PAGE },
        credential,
      }).pipe(Effect.map((answer) => answer.products)),
    ).pipe(
      Effect.map((page) =>
        page.items.map((product) => ({ ...product, status: product.status ?? "" })),
      ),
    );

  const product: ZentaoApi["Service"]["product"] = (id, credential) =>
    send("product", Product, {
      method: "GET",
      path: `/api.php/v1/products/${encodeURIComponent(String(id))}`,
      credential,
    }).pipe(Effect.map((found) => ({ ...found, status: found.status ?? "" })));

  const listBugs: ZentaoApi["Service"]["listBugs"] = (input) =>
    send(
      "listBugs",
      Schema.Struct({
        total: Schema.optional(Schema.NullOr(Schema.Number)),
        bugs: Schema.Array(Bug),
      }),
      {
        method: "GET",
        path: `/api.php/v1/products/${encodeURIComponent(input.productId)}/bugs`,
        query: {
          limit: input.limit,
          page: input.page,
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.order === undefined ? {} : { order: input.order }),
        },
      },
    ).pipe(
      Effect.map((answer) => ({ bugs: answer.bugs, total: answer.total ?? answer.bugs.length })),
    );

  const getBug: ZentaoApi["Service"]["getBug"] = (key) =>
    send("getBug", Bug, { method: "GET", path: `/api.php/v1/bugs/${encodeURIComponent(key)}` });

  const users: ZentaoApi["Service"]["users"] = (credential) =>
    paged((page) =>
      send("users", Schema.Struct({ users: Schema.Array(User) }), {
        method: "GET",
        path: "/api.php/v1/users",
        query: { page, limit: PAGE },
        credential,
      }).pipe(Effect.map((answer) => answer.users)),
    ).pipe(Effect.map((page) => page.items));

  return ZentaoApi.of({
    origin: stored("origin").pipe(Effect.map((connection) => connection.origin)),
    viewer,
    products,
    product,
    listBugs,
    getBug,
    users,
  });
});

export const layer = Layer.effect(ZentaoApi, make);
