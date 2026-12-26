import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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
  confirmed: 0,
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
  readonly headers: Readonly<Record<string, string>>;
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
        // API bodies are JSON; the workflow pages post urlencoded forms.
        const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "";
        let parsed: unknown = null;
        if (text.length > 0) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = Object.fromEntries(new URLSearchParams(text));
          }
        }
        const seen: Seen = {
          method: request.method,
          url: url.origin,
          path: url.pathname,
          query: url.searchParams,
          headers: { ...request.headers },
          token: request.headers["token"],
          body: parsed,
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
  it.effect("announces the mark clients draw beside its issues", () =>
    Effect.gen(function* () {
      const { tracker } = fakeZentao({});
      const api = yield* tracker;
      expect(api.standalone.mark).toEqual({
        viewBox: 24,
        d: "M4 4h16v3L7.4 17H20v3H4v-3L16.6 7H4V4Z",
      });
    }),
  );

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
      expect(summary.state).toEqual({ category: "closed", name: "已关闭" });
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
        setState: true,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      });
      expect(issue.states.map((state) => state.name)).toEqual(["激活", "已确认", "已解决"]);
      expect(issue.events.map((event) => [event.kind, event.detail])).toEqual([
        ["unassigned", "zhangsan"],
        ["assigned", "wangwu"],
        ["state-changed", "resolved"],
      ]);
      expect(issue.linkedPullRequests).toEqual([]);
    }),
  );

  it.effect("moves a bug through the workflow, proving each move by reading back", () =>
    Effect.gen(function* () {
      let record: Record<string, unknown> = { ...detail(), confirmed: 0, activatedCount: 0 };
      const { tracker, requests } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "POST /user-login.html": () =>
          new Response(null, { status: 200, headers: { "set-cookie": "zentaosid=sid1" } }),
        // The confirm page sets the field and answers with its little redirect script.
        "POST /bug-batchConfirm.html": () => {
          record = { ...record, confirmed: 1 };
          return new Response("<script>parent.location='/my-work-bug.html';</script>", {
            status: 200,
          });
        },
        // The activate page reopens it: it bumps the counter and clears the resolution, while
        // 确认 stays set, exactly as ZenTao's own page does.
        "POST /bug-activate-101.html": () => {
          record = {
            ...record,
            status: "active",
            activatedCount: ((record.activatedCount as number | undefined) ?? 0) + 1,
            resolution: "",
            resolvedBy: null,
            closedBy: null,
            closedDate: null,
          };
          return new Response("<script>parent.location='/bug-view-101.html';</script>", {
            status: 200,
          });
        },
        // The resolve page writes the 方案 and moves the status, which the REST PUT cannot.
        "POST /bug-resolve-101.html": (seen) => {
          const form = seen.body as Record<string, string>;
          record = {
            ...record,
            status: "resolved",
            resolution: form["resolution"] ?? "",
            resolvedBy: user("wangwu", "王五"),
            resolvedDate: "2026-12-07T02:00:00.000Z",
          };
          return new Response("<script>parent.location='/bug-view-101.html';</script>", {
            status: 200,
          });
        },
        // The close page is what moves a resolved bug to closed.
        "POST /bug-close-101.html": () => {
          record = {
            ...record,
            status: "closed",
            closedBy: user("wangwu", "王五"),
            closedDate: "2026-12-07T03:00:00.000Z",
          };
          return new Response("<script>parent.location='/bug-view-101.html';</script>", {
            status: 200,
          });
        },
        "GET /api.php/v1/bugs/101": () => record,
        "GET /api.php/v1/user": () => ({ profile: user("wangwu", "王五") }),
        // The instance answers a PUT with the bug as it was, before the change lands. It takes
        // the 方案 field but leaves `status` alone — the bug that this tracker once walked into.
        "PUT /api.php/v1/bugs/101": (seen) => {
          const { status: _ignored, ...accepted } = seen.body as Record<string, unknown>;
          const next = { ...record, ...accepted };
          // The instance names people as objects; a cleared one reads back as null.
          for (const field of ["resolvedBy", "closedBy", "assignedTo", "openedBy"]) {
            if (typeof next[field] === "string") {
              next[field] = next[field] === "" ? null : user(next[field] as string, "");
            }
          }
          record = next;
          return { ...detail(), confirmed: 0, status: "active" };
        },
      });
      const api = yield* tracker;
      const bug = { cwd: target.cwd, host: target.host, scope: "10", key: "101" };
      yield* api.setState!({ ...bug, state: "已确认" });
      expect(record.confirmed).toBe(1);
      yield* api.setState!({ ...bug, state: "已解决" });
      expect(record.status).toBe("resolved");
      yield* api.setState!({ ...bug, state: "已关闭" });
      expect(record.status).toBe("closed");
      yield* api.setState!({ ...bug, state: "激活" });
      expect(record.status).toBe("active");
      expect(record.resolution).toBe("");
      expect(record.activatedCount).toBe(1);
      // A reopened bug reads 激活 again even though 确认 stayed set, like ZenTao's own pages.
      const reopened = yield* api.getIssue({ ...bug });
      expect(reopened.state.name).toBe("激活");
      expect(reopened.states.map((state) => state.name)).toEqual(["激活", "已解决"]);
      const confirms = requests.filter((seen) => seen.path.endsWith("/bug-batchConfirm.html"));
      expect(confirms.length).toBe(1);
      expect(confirms[0]!.body).toEqual({ "bugIDList[]": "101" });
      expect(confirms[0]!.headers["cookie"]).toBe("zentaosid=sid1");
      const activates = requests.filter((seen) => seen.path.endsWith("/bug-activate-101.html"));
      expect(activates.length).toBe(1);
      expect(activates[0]!.body).toEqual({ assignedTo: "wangwu", comment: "" });
      // Resolving and closing ride their own pages: the REST PUT takes the 方案 but never the
      // status, so a move through it would leave the bug open.
      const resolves = requests.filter((seen) => seen.path.endsWith("/bug-resolve-101.html"));
      expect(resolves.length).toBe(1);
      expect(resolves[0]!.body).toEqual({ resolution: "fixed", resolvedBuild: "", comment: "" });
      expect(resolves[0]!.headers["cookie"]).toBe("zentaosid=sid1");
      const closes = requests.filter((seen) => seen.path.endsWith("/bug-close-101.html"));
      expect(closes.length).toBe(1);
      expect(closes[0]!.body).toEqual({ comment: "" });
      expect(requests.filter((seen) => seen.method === "PUT")).toEqual([]);
    }),
  );

  it.effect("refuses the moves ZenTao's workflow does not allow", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "GET /api.php/v1/bugs/101": () => detail(),
        "GET /api.php/v1/user": () => ({ profile: user("wangwu", "王五") }),
      });
      const api = yield* tracker;
      const bug = { cwd: target.cwd, host: target.host, scope: "10", key: "101" };
      const refused = yield* api.setState!({ ...bug, state: "已关闭" }).pipe(Effect.flip);
      expect(refused.detail).toBe("Only a resolved Zentao bug can be closed.");
      const back = yield* api.setState!({ ...bug, state: "激活" }).pipe(Effect.flip);
      expect(back.detail).toBe("Only a resolved or closed Zentao bug can go back to active.");
      const unknown = yield* api.setState!({ ...bug, state: "已完成" }).pipe(Effect.flip);
      expect(unknown.detail).toBe(`"已完成" is not a state this tracker offers.`);
      expect(requests.some((seen) => seen.method === "PUT")).toBe(false);
      expect(requests.some((seen) => seen.path.includes("bug-batchConfirm"))).toBe(false);
      expect(requests.some((seen) => seen.path.includes("user-login"))).toBe(false);
    }),
  );

  it.effect("reports a resolve the instance did not apply instead of claiming success", () =>
    Effect.gen(function* () {
      // The resolve page answers as if it worked, but the bug stays active. Only the read-back
      // catches it, which is why a move is never trusted from its response.
      const record = { ...detail(), confirmed: 0, activatedCount: 0 };
      const { tracker } = fakeZentao({
        "POST /api.php/v1/tokens": () => ({ token: "tok1" }),
        "POST /user-login.html": () =>
          new Response(null, { status: 200, headers: { "set-cookie": "zentaosid=sid1" } }),
        "POST /bug-resolve-101.html": () =>
          new Response("<script>parent.location='/bug-view-101.html';</script>", { status: 200 }),
        "GET /api.php/v1/bugs/101": () => record,
        "GET /api.php/v1/user": () => ({ profile: user("wangwu", "王五") }),
      });
      const api = yield* tracker;
      const refused = yield* api.setState!({
        cwd: target.cwd,
        host: target.host,
        scope: "10",
        key: "101",
        state: "已解决",
      }).pipe(Effect.flip);
      expect(refused.detail).toBe("Zentao did not apply the move; the bug stayed where it was.");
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
