import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { IssueTrackerCredential } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { htmlToMarkdown } from "./html.ts";
import * as ZentaoApi from "./ZentaoApi.ts";
import * as ZentaoIssueTracker from "./ZentaoIssueTracker.ts";

const STORED: IssueTrackerCredential = {
  token: "pass_stored",
  fields: { site: "zentao.example.com", account: "wangwu" },
};

const user = (account: string, realname: string) => ({
  id: 139,
  account,
  realname,
  avatar: "",
});

const bug = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  product: 10,
  title: `Bug ${id}`,
  severity: 3,
  pri: 2,
  keywords: "",
  steps: "<p>step <b>one</b></p>",
  status: "active",
  statusName: "激活",
  openedBy: user("zhangsan", "张三"),
  openedDate: "2026-11-27T08:09:41Z",
  assignedTo: user("lisi", "李四"),
  assignedDate: "2026-11-27T08:09:41Z",
  resolvedBy: null,
  resolution: "",
  resolvedDate: null,
  closedBy: null,
  closedDate: null,
  lastEditedDate: "2026-11-27T09:00:00Z",
  mailto: [],
  ...overrides,
});

const detail = (overrides: Record<string, unknown> = {}, extra = {}) => ({
  ...bug(101, overrides),
  productName: "NN",
  actions: [
    {
      id: 1,
      actor: "zhangsan",
      action: "opened",
      date: "2026-11-27 16:09:42",
      comment: "",
      history: [],
    },
    {
      id: 2,
      actor: "lisi",
      action: "assigned",
      date: "2026-11-27 17:00:00",
      comment: "",
      history: [{ field: "assignedTo", old: "zhangsan", new: "wangwu" }],
    },
    {
      id: 3,
      actor: "lisi",
      action: "edited",
      date: "2026-11-27 17:05:00",
      comment: "<p>looks <strong>bad</strong></p>",
      history: [],
    },
    {
      id: 4,
      actor: "zhangsan",
      action: "resolved",
      date: "2026-11-27 18:00:00",
      comment: "",
      history: [
        { field: "status", old: "active", new: "resolved" },
        { field: "resolution", old: "", new: "fixed" },
      ],
    },
  ],
  ...extra,
});

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly token: string | undefined;
  readonly body: unknown;
}

/** Answers each request by `METHOD /path`, the way the site would. */
function fakeZentao(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          url: url.origin,
          path: url.pathname,
          query: url.searchParams,
          token: request.headers["token"],
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[`${seen.method} ${seen.path}`];
        const answered = answer?.(seen);
        const response =
          answered instanceof Response
            ? answered
            : answered === undefined
              ? Response.json({ error: `No answer for ${seen.path}` }, { status: 400 })
              : Response.json(answered);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );
  const tracker = ZentaoIssueTracker.make.pipe(
    Effect.provide(ZentaoApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/web", host: "zentao", scope: "10" };
const listInput = {
  ...target,
  state: "open",
  involvement: "all",
  limit: 30,
  sort: "updated",
} as const;

describe("ZentaoIssueTracker", () => {
  it.effect("vets a credential before anything is stored", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "GET /api.php/v1/user": () => ({
          profile: { ...user("wangwu", "王五"), view: { products: "10,6,28" } },
        }),
        "GET /api.php/v1/products": () => ({
          products: [
            { id: 10, name: "NN", status: "normal" },
            { id: 28, name: "  ", status: "normal" },
          ],
        }),
        // Product 6 is a shadow product the list omits but the viewer can still see.
        "GET /api.php/v1/products/6": () => ({ id: 6, name: "商店交易", status: "normal" }),
      });
      const probe = yield* tracker.pipe(
        Effect.flatMap((api) =>
          api.probeCredential({
            token: "pass_new",
            fields: { site: "zentao.example.com", account: "wangwu" },
          }),
        ),
      );
      expect(probe.account).toBe("wangwu");
      expect(probe.workspace).toBe("zentao.example.com");
      expect(probe.scopes).toEqual([
        { key: "10", name: "NN" },
        { key: "6", name: "商店交易" },
      ]);
      expect(requests.filter((seen) => seen.path.endsWith("/tokens")).length).toBe(1);
      expect(requests.every((seen) => seen.path.endsWith("/tokens") || seen.token === "tok1")).toBe(
        true,
      );
    }),
  );

  it.effect("keeps one session and logs in again when it expires", () =>
    Effect.gen(function* () {
      let logins = 0;
      let expired = false;
      const { tracker } = fakeZentao({
        "POST /api.php/v1/tokens": () => {
          logins += 1;
          return { token: `tok${logins}` };
        },
        "GET /api.php/v1/user": () => {
          if (expired) {
            expired = false;
            return new Response(null, { status: 401 });
          }
          return { profile: user("wangwu", "王五") };
        },
      });
      const api = yield* tracker;
      expect(yield* api.getViewer({ cwd: target.cwd, host: target.host })).toBe("wangwu");
      expect(yield* api.getViewer({ cwd: target.cwd, host: target.host })).toBe("wangwu");
      expired = true;
      expect(yield* api.getViewer({ cwd: target.cwd, host: target.host })).toBe("wangwu");
      expect(logins).toBe(2);
    }),
  );

  it.effect("lets the server narrow assigned and authored bugs to the account", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "GET /api.php/v1/products/10/bugs": (seen) => {
          const status = seen.query.get("status");
          if (status === "assigntome") {
            // The person browse types answer open and closed together.
            return {
              total: 2,
              bugs: [
                bug(201, { assignedTo: user("wangwu", "王五") }),
                bug(205, {
                  status: "closed",
                  statusName: "关闭",
                  assignedTo: user("wangwu", "王五"),
                  closedDate: "2026-11-28T10:00:00Z",
                }),
              ],
            };
          }
          if (status === "openedbyme") return { total: 0, bugs: [] };
          // The unclosed default; only `status=all` reaches closed.
          const bugs = [
            bug(201, { assignedTo: user("wangwu", "王五") }),
            bug(202),
            bug(203, {
              status: "closed",
              statusName: "关闭",
              assignedTo: user("closed", "Closed"),
              closedDate: "2026-11-28T10:00:00Z",
            }),
          ];
          const shown = status === "all" ? bugs : bugs.filter((entry) => entry.status !== "closed");
          return { total: shown.length, bugs: shown };
        },
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({
        ...listInput,
        involvement: "assigned",
        viewer: "wangwu",
      });
      expect(page.items.map((issue) => issue.key)).toEqual(["201"]);
      expect(page.nextCursor).toBeNull();
      const closed = yield* api.listIssues({
        ...listInput,
        involvement: "assigned",
        viewer: "wangwu",
        state: "closed",
      });
      expect(closed.items.map((issue) => issue.key)).toEqual(["205"]);
      const every = yield* api.listIssues({
        ...listInput,
        involvement: "assigned",
        viewer: "wangwu",
        state: "all",
      });
      expect(every.items.map((issue) => issue.key)).toEqual(["201", "205"]);
      const open = yield* api.listIssues(listInput);
      expect(open.items.map((issue) => issue.key)).toEqual(["201", "202"]);
      const authored = yield* api.listIssues({
        ...listInput,
        involvement: "authored",
        viewer: "wangwu",
      });
      expect(authored.items).toEqual([]);
      expect(requests.some((seen) => seen.query.get("status") === "assigntome")).toBe(true);
      expect(requests.some((seen) => seen.query.get("status") === "openedbyme")).toBe(true);
      expect(
        requests
          .filter((seen) => seen.path.endsWith("/bugs"))
          .every((seen) => seen.query.get("order") === "lastEditedDate_desc"),
      ).toBe(true);
      const summary = closed.items[0]!;
      expect(summary.displayKey).toBe("#205");
      expect(summary.url).toBe("https://zentao.example.com/bug-view-205.html");
      expect(summary.state).toEqual({ category: "closed", name: "关闭" });
      expect(summary.assignees).toEqual([{ login: "wangwu", name: "王五", avatarUrl: null }]);
    }),
  );

  it.effect("keeps paging while a client filter leaves the page short", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "GET /api.php/v1/products/10/bugs": (seen) => {
          const page = Number(seen.query.get("page") ?? "1");
          const fill = (from: number, to: number) =>
            Array.from({ length: to - from }, (_, index) => bug(from + index));
          if (page === 1) return { total: 250, bugs: fill(300, 400) };
          if (page === 2) return { total: 250, bugs: fill(200, 300) };
          return {
            total: 250,
            bugs: [...fill(100, 199), bug(199, { mailto: [user("wangwu", "王五")] })],
          };
        },
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({
        ...listInput,
        involvement: "mentioned",
        viewer: "wangwu",
        limit: 30,
      });
      expect(page.items.map((issue) => issue.key)).toEqual(["199"]);
      expect(page.nextCursor).toBeNull();
      expect(requests.filter((seen) => seen.path.endsWith("/bugs")).length).toBe(3);
    }),
  );

  it.effect("maps a detail with body, comments and events from the action trail", () =>
    Effect.gen(function* () {
      const { tracker } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "GET /api.php/v1/bugs/101": () => detail(),
        "GET /api.php/v1/user": () => ({ profile: user("wangwu", "王五") }),
      });
      const api = yield* tracker;
      const issue = yield* api.getIssue({ ...target, key: "101" });
      expect(issue.displayKey).toBe("#101");
      expect(issue.body).toContain("step **one**");
      expect(issue.commentCount).toBe(1);
      expect(issue.comments.length).toBe(1);
      expect(issue.comments[0]!.body).toBe("looks **bad**");
      expect(issue.comments[0]!.author!.login).toBe("lisi");
      expect(issue.comments[0]!.createdAt.startsWith("2026-11-27T09:05")).toBe(true);
      expect(issue.viewer).toBe("wangwu");
      expect(issue.viewerPermissions).toEqual({
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      });
      expect(issue.states).toEqual([]);
      expect(issue.events.map((event) => [event.kind, event.detail])).toEqual([
        ["unassigned", "zhangsan"],
        ["assigned", "wangwu"],
        ["state-changed", "resolved"],
      ]);
      expect(issue.linkedPullRequests).toEqual([]);
    }),
  );

  it.effect("refuses to read without a stored credential", () =>
    Effect.gen(function* () {
      const { tracker } = fakeZentao({}, null);
      const error = yield* tracker.pipe(
        Effect.flatMap((api) => api.listIssues(listInput)),
        Effect.flip,
      );
      expect(error.reason).toBe("unauthenticated");
      expect(error.detail).toBe("Zentao is not connected on this server.");
    }),
  );

  it.effect("says what a bad site is missing", () =>
    Effect.gen(function* () {
      const { tracker } = fakeZentao(
        {},
        { token: "pass", fields: { site: "not a site", account: "wangwu" } },
      );
      const error = yield* tracker.pipe(
        Effect.flatMap((api) => api.listIssues(listInput)),
        Effect.flip,
      );
      expect(error.reason).toBe("unauthenticated");
      expect(error.detail).toBe("Enter the Zentao site as zentao.example.com.");
    }),
  );

  describe("htmlToMarkdown", () => {
    const origin = "https://zentao.example.com";

    it("unwraps spans and decodes entities", () => {
      expect(
        htmlToMarkdown(
          '<p><span style="color:red">a &nbsp;&amp;&nbsp; b &lt;c&gt;</span></p>',
          origin,
        ),
      ).toBe("a  &  b <c>");
    });

    it("resolves relative images and keeps absolute ones", () => {
      expect(
        htmlToMarkdown(
          '<p><img src="/data/upload/1.png" alt="shot"><img src="https://elsewhere.test/2.png"></p>',
          origin,
        ),
      ).toBe(
        "![shot](https://zentao.example.com/data/upload/1.png) ![](https://elsewhere.test/2.png)",
      );
    });

    it("numbers ordered lists and nests bullets", () => {
      expect(
        htmlToMarkdown("<ol><li>first</li><li>second<ul><li>inner</li></ul></li></ol>", origin),
      ).toBe("1. first\n2. second\n  - inner");
    });

    it("fences pre blocks and renders tables", () => {
      expect(htmlToMarkdown("<pre>if (a &lt; b) {\n  run();\n}</pre>", origin)).toBe(
        "```\nif (a < b) {\n  run();\n}\n```",
      );
      expect(
        htmlToMarkdown(
          "<table><tr><th>os</th><th>browser</th></tr><tr><td>win</td><td>chrome</td></tr></table>",
          origin,
        ),
      ).toBe("| os | browser |\n| --- | --- |\n| win | chrome |");
    });
  });
});
