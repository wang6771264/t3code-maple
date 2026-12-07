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
import * as Cookies from "effect/http/Cookies";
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
  /** 0 or 1; ZenTao's 确认 is a field on the bug, not a status of its own. */
  confirmed: Schema.optional(Schema.NullOr(Schema.Number)),
  /** How often the web activate page has reopened it; the REST PUT cannot write this. */
  activatedCount: Schema.optional(Schema.NullOr(Schema.Number)),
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
    /**
     * Rewrites the named fields of a bug. ZenTao's model refuses some transitions silently and
     * answers every PUT with the bug as it was before, so the caller must read the bug back and
     * verify, never trust this response.
     *
     * It does **not** move `status`: a PUT carrying `status: "resolved"` writes the 方案 and
     * leaves the bug open. Every workflow move (确认, 解决, 关闭, 激活) therefore rides its own
     * web page — see `confirmBug`, `resolveBug`, `closeBug` and `activateBug`.
     */
    readonly updateBug: (
      key: string,
      patch: {
        readonly confirmed?: 0 | 1;
        readonly status?: "active" | "resolved" | "closed";
        readonly resolution?: string;
        readonly resolvedBy?: string;
        readonly closedBy?: string;
        readonly activatedCount?: number;
      },
    ) => Effect.Effect<void, IssueTrackerError>;
    /**
     * Confirms a bug (ZenTao's 确认). The REST API filters the field out of every PUT, so this
     * drives the workflow page the bug browse table posts to (`bug-batchConfirm.html`) with the
     * same account's web session. The caller still verifies by reading the bug back.
     */
    readonly confirmBug: (key: string) => Effect.Effect<void, IssueTrackerError>;
    /**
     * Reopens a bug (ZenTao's 激活) through its web page, which is what bumps ZenTao's reopened
     * counter and clears the resolution fields; the REST API's PUT keeps both, so a reopened bug
     * would read as if never resolved. The caller still verifies by reading the bug back.
     */
    readonly activateBug: (
      key: string,
      assignedTo: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    /**
     * Resolves a bug (ZenTao's 解决) through its web page. The REST API's PUT takes the
     * `resolution` field but leaves `status` alone, so a bug resolved that way reads as open with
     * a 方案 filled in. The page posts `resolution`, `resolvedBuild` and `comment`; the caller
     * still verifies by reading the bug back.
     */
    readonly resolveBug: (
      key: string,
      resolution: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    /**
     * Closes a bug (ZenTao's 关闭) through its web page, for the same reason: the REST API's PUT
     * does not move `status`. Only a resolved bug closes. The caller still verifies by reading the
     * bug back.
     */
    readonly closeBug: (key: string) => Effect.Effect<void, IssueTrackerError>;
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
    const body = yield* response.text.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.orElseSucceed(() => ""),
    );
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
      readonly method: "GET" | "POST" | "PUT";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      /** A urlencoded form body, for the workflow pages the REST API does not cover. */
      readonly form?: Readonly<Record<string, string>> | undefined;
      readonly headers?: Readonly<Record<string, string>> | undefined;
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
      });
      const signed =
        input.token === undefined
          ? base
          : base.pipe(HttpClientRequest.setHeader("Token", input.token));
      const loaded =
        input.form !== undefined
          ? signed.pipe(HttpClientRequest.bodyUrlParams(input.form))
          : input.body === undefined
            ? signed.pipe(HttpClientRequest.acceptJson)
            : signed.pipe(
                HttpClientRequest.acceptJson,
                HttpClientRequest.bodyJsonUnsafe(input.body),
              );
      const outgoing = Object.entries(input.headers ?? {}).reduce(
        (acc, [key, value]) => acc.pipe(HttpClientRequest.setHeader(key, value)),
        loaded,
      );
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
    const { token } = yield* respond(
      operation,
      Schema.Struct({ token: Schema.String }),
      response,
    ).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) =>
        Cause.isTimeoutError(error)
          ? fail(operation, "failed", "Zentao took too long to answer; try again.", {
              cause: error,
            })
          : error,
      ),
    );
    yield* Deferred.succeed(gate, token);
    return yield* Deferred.await(gate);
  });

  const send = Effect.fn("ZentaoApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    input: {
      readonly method: "GET" | "POST" | "PUT";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly credential?: IssueTrackerCredential | undefined;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "zentao.operation": operation });
    const connection =
      input.credential === undefined
        ? yield* stored(operation)
        : yield* toConnection(operation, input.credential);
    const attempt = (token: string) =>
      request(operation, connection, {
        method: input.method,
        path: input.path,
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.body === undefined ? {} : { body: input.body }),
        token,
      });
    let response = yield* attempt(yield* authenticate(operation, connection, false));
    if (response.status === 401) {
      // The session expired or the password changed: log in once more and retry.
      response = yield* attempt(yield* authenticate(operation, connection, true));
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* refusal(operation, response);
    }
    // The request timeout above only bounds the response headers; the instance also stalls
    // whole bodies, so the read carries its own deadline.
    return yield* respond(operation, schema, response).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) =>
        Cause.isTimeoutError(error)
          ? fail(operation, "failed", "Zentao took too long to answer; try again.", {
              cause: error,
            })
          : error,
      ),
    );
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

  const updateBug: ZentaoApi["Service"]["updateBug"] = (key, patch) =>
    // The instance answers the PUT with the bug as it was, so the body is ignored; verifying is
    // the caller's job.
    send("updateBug", Schema.Struct({}), {
      method: "PUT",
      path: `/api.php/v1/bugs/${encodeURIComponent(key)}`,
      body: patch,
    }).pipe(Effect.asVoid);

  /** One web session per connection, for the workflow moves the REST API cannot express. */
  const webSessions = yield* Ref.make(new Map<string, string>());

  const webLogin = Effect.fn("ZentaoApi.webLogin")(function* (
    operation: string,
    connection: ZentaoConnection,
    force: boolean,
  ): Effect.fn.Return<string, IssueTrackerError> {
    const key = `${connection.origin}|${connection.account}|${connection.password}`;
    if (force) {
      yield* Ref.update(webSessions, (map) => {
        const next = new Map(map);
        next.delete(key);
        return next;
      });
    }
    const existing = (yield* Ref.get(webSessions)).get(key);
    if (existing !== undefined) return existing;
    const response = yield* request(operation, connection, {
      method: "POST",
      path: "/user-login.html",
      form: { account: connection.account, password: connection.password, referer: "/" },
    });
    if (response.status < 200 || response.status >= 300) {
      return yield* refusal(operation, response);
    }
    const session = Option.getOrUndefined(Cookies.getValue(response.cookies, "zentaosid"));
    if (session === undefined) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Zentao did not open a web session for that account or password.",
      );
    }
    yield* Ref.update(webSessions, (map) => new Map(map).set(key, session));
    return session;
  });

  /**
   * Drives one of the workflow pages the bug browse table posts to, with the account's web
   * session. The page answers a worked move with a tiny redirect script; anything else means the
   * web session is gone, so log in once more and try again before giving up.
   */
  const runWebMove = Effect.fn("ZentaoApi.runWebMove")(function* (
    operation: string,
    connection: ZentaoConnection,
    path: string,
    form: Readonly<Record<string, string>>,
  ): Effect.fn.Return<void, IssueTrackerError> {
    const move = (cookie: string) =>
      request(operation, connection, {
        method: "POST",
        path,
        form,
        headers: { Cookie: `zentaosid=${cookie}` },
      });
    const worked = (response: HttpClientResponse.HttpClientResponse) =>
      response.text.pipe(
        Effect.map((body) => body.includes("parent.location")),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => false),
      );
    let response = yield* move(yield* webLogin(operation, connection, false));
    if (response.status < 200 || response.status >= 300 || !(yield* worked(response))) {
      response = yield* move(yield* webLogin(operation, connection, true));
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* refusal(operation, response);
    }
    if (!(yield* worked(response))) {
      return yield* fail(operation, "failed", "Zentao did not run the move; try again.");
    }
  });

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
    updateBug,
    confirmBug: Effect.fn("ZentaoApi.confirmBug")(function* (key) {
      const connection = yield* stored("confirmBug");
      return yield* runWebMove("confirmBug", connection, "/bug-batchConfirm.html", {
        "bugIDList[]": key,
      });
    }),

    activateBug: Effect.fn("ZentaoApi.activateBug")(function* (key, assignedTo) {
      const connection = yield* stored("activateBug");
      return yield* runWebMove(
        "activateBug",
        connection,
        `/bug-activate-${encodeURIComponent(key)}.html`,
        { assignedTo, comment: "" },
      );
    }),

    resolveBug: Effect.fn("ZentaoApi.resolveBug")(function* (key, resolution) {
      const connection = yield* stored("resolveBug");
      // `resolvedBuild` is the build the fix lands in; ZenTao takes the empty value as "not
      // chosen", which its own page also allows.
      return yield* runWebMove(
        "resolveBug",
        connection,
        `/bug-resolve-${encodeURIComponent(key)}.html`,
        { resolution, resolvedBuild: "", comment: "" },
      );
    }),

    closeBug: Effect.fn("ZentaoApi.closeBug")(function* (key) {
      const connection = yield* stored("closeBug");
      return yield* runWebMove(
        "closeBug",
        connection,
        `/bug-close-${encodeURIComponent(key)}.html`,
        { comment: "" },
      );
    }),

    users,
  });
});

export const layer = Layer.effect(ZentaoApi, make);
