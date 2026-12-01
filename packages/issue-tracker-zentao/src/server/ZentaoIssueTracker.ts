/**
 * ZenTao as an issue tracker. A scope is a product id and an issue key its bug id. The v1 API
 * filters by browse type: the signed-in account's own (`assigntome`, `openedbyme`) or the whole
 * product. It cannot file, edit or comment on a bug; what it can do is move a bug through its
 * workflow, verified by reading the bug back because a refused move answers HTTP 200.
 */
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import {
  type IssueActor,
  type IssueCapabilities,
  type IssueComment,
  type IssueEvent,
  type IssueState,
  type IssueViewerPermissions,
  type StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import type {
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import { htmlToMarkdown, iso } from "./html.ts";
import * as ZentaoApi from "./ZentaoApi.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: ZentaoApi.KIND,
  displayName: "Zentao",
  // Self-hosted instances share no domain; the one this server reads is part of the credential.
  host: "zentao",
  scopeNoun: "product",
  mark: {
    viewBox: 24,
    d: "M4 4h16v3L7.4 17H20v3H4v-3L16.6 7H4V4Z",
  },
  credential: {
    label: "Password",
    helpUrl: null,
    fields: [
      { key: "site", label: "Site", placeholder: "zentao.example.com" },
      { key: "account", label: "Account", placeholder: "wangwu" },
    ],
  },
};

/** ZenTao's REST API cannot file, edit or comment on a bug; it can move one through the workflow. */
const CAPABILITIES: IssueCapabilities = {
  create: false,
  edit: false,
  comment: false,
  labels: false,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: false,
};

const VIEWER_PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: false,
  edit: false,
  labels: false,
  assignees: false,
};

/**
 * The states a move may name, in workflow order. ZenTao's 确认 is a field, not a status: a fresh
 * active bug is unconfirmed (激活) or confirmed (已确认), and a reopened one reads 激活 again no
 * matter the field, which is how ZenTao's own pages show it. Which of them an issue may move to
 * depends on where it stands, so `statesOf` lists the moves the tracker can actually make.
 */
const STATES = {
  active: { category: "open", name: "激活" },
  confirmed: { category: "open", name: "已确认" },
  resolved: { category: "open", name: "已解决" },
  closed: { category: "closed", name: "已关闭" },
} satisfies Record<string, IssueState>;

const stateName = (name: string) =>
  [STATES.active, STATES.confirmed, STATES.resolved, STATES.closed].find(
    (state) => state.name === name,
  )?.name;

const COMMENTS_PAGE = 50;

/**
 * ZenTao stamps action times in the server's zone and names none. The bug's own ISO
 * `openedDate` beside its `opened` action pins the offset, rounded to the minute; without the
 * pair the naive times read as UTC.
 */
function zoneOffset(bug: ZentaoApi.ZentaoBug): number {
  const opened = bug.openedDate;
  const action = (bug.actions ?? []).find((entry) => entry.action === "opened")?.date;
  if (opened == null || action == null) return 0;
  const real = DateTime.make(opened.trim());
  const naive = DateTime.make(`${action.trim().replace(" ", "T")}Z`);
  if (Option.isNone(real) || Option.isNone(naive)) return 0;
  const offset = DateTime.toEpochMillis(naive.value) - DateTime.toEpochMillis(real.value);
  return Math.abs(offset) > 14 * 3_600_000 ? 0 : Math.round(offset / 300_000) * 300_000;
}

const isClosed = (status: string) => status === "closed";

/** The bug's state, named from the fixed table so a move can match on it exactly. */
const toState = (bug: ZentaoApi.ZentaoBug): IssueState => {
  if (bug.status === "resolved") return STATES.resolved;
  if (isClosed(bug.status)) return STATES.closed;
  const neverReopened = (bug.activatedCount ?? 0) === 0;
  return bug.confirmed === 1 && neverReopened ? STATES.confirmed : STATES.active;
};

/**
 * The moves this bug may take, named for `setState`. An unconfirmed active bug can be confirmed
 * or resolved; a reopened one only resolved, since confirming again would not change anything
 * the tracker shows; a resolved one closes or goes back; a closed one only goes back.
 */
function statesOf(bug: ZentaoApi.ZentaoBug): ReadonlyArray<IssueState> {
  if (bug.status === "resolved") return [STATES.resolved, STATES.active, STATES.closed];
  if (isClosed(bug.status)) return [STATES.closed, STATES.active];
  if (toState(bug).name === STATES.confirmed.name) return [STATES.confirmed, STATES.resolved];
  return bug.confirmed === 1
    ? [STATES.active, STATES.resolved]
    : [STATES.active, STATES.confirmed, STATES.resolved];
}

/** `assignedTo` holds the pseudo-user `closed` once a bug is done, which is no assignee. */
const assigneeOf = (bug: ZentaoApi.ZentaoBug): ZentaoApi.ZentaoUser | null => {
  const account = bug.assignedTo?.account.trim() ?? "";
  return account === "" || account === "closed" ? null : bug.assignedTo!;
};

function toActor(user: ZentaoApi.ZentaoUser): IssueActor {
  return {
    login: user.account,
    name: user.realname?.trim() || user.account,
    avatarUrl: user.avatar?.trim() || null,
  };
}

const actorOrNull = (user: ZentaoApi.ZentaoUser | null | undefined) =>
  user == null ? null : toActor(user);

const bugUrl = (origin: string, id: number) => `${origin}/bug-view-${id}.html`;

function toSummary(
  bug: ZentaoApi.ZentaoBug,
  origin: string,
  commentCount = 0,
): TrackerIssueSummary {
  return {
    key: String(bug.id),
    displayKey: `#${bug.id}`,
    title: bug.title,
    url: bugUrl(origin, bug.id),
    author: actorOrNull(bug.openedBy),
    state: toState(bug),
    createdAt: iso(bug.openedDate ?? ""),
    updatedAt: iso(bug.lastEditedDate ?? bug.openedDate ?? ""),
    closedAt: bug.closedDate == null ? null : iso(bug.closedDate),
    assignees: assigneeOf(bug) === null ? [] : [toActor(bug.assignedTo!)],
    labels: [],
    commentCount,
  };
}

const actionActor = (action: ZentaoApi.ZentaoAction): IssueActor | null => {
  const account = action.actor?.trim() ?? "";
  return account === "" ? null : { login: account, name: null, avatarUrl: null };
};

/** A comment in ZenTao is an action row whose comment text is not empty. */
const toComments = (bug: ZentaoApi.ZentaoBug, origin: string, offsetMs: number): IssueComment[] =>
  (bug.actions ?? [])
    .filter((action) => (action.comment ?? "").trim().length > 0)
    .map((action) => ({
      id: String(action.id),
      author: actionActor(action),
      body: htmlToMarkdown(action.comment ?? "", origin),
      createdAt: iso(action.date ?? "", offsetMs),
      url: null,
    }));

/** Field changes ride the action's history; the action name says what kind of move it was. */
function toEvents(bug: ZentaoApi.ZentaoBug, offsetMs: number): IssueEvent[] {
  const events: IssueEvent[] = [];
  for (const action of bug.actions ?? []) {
    if (action.action === "opened") continue;
    const actor = actionActor(action);
    const at = iso(action.date ?? "", offsetMs);
    const resolution = (action.history ?? []).find(
      (entry) => entry.field === "resolution" && (entry.new ?? "").trim() !== "",
    )?.new;
    const add = (kind: IssueEvent["kind"], detail: string | null, suffix: string) =>
      events.push({ id: `${action.id}:${suffix}`, kind, actor, createdAt: at, detail });
    for (const [index, entry] of (action.history ?? []).entries()) {
      const field = entry.field ?? "";
      const from = (entry.old ?? "").trim();
      const to = (entry.new ?? "").trim();
      if (field === "status") {
        if (to === "closed") add("closed", resolution?.trim() ?? null, `s${index}`);
        else if (from === "closed" || (from === "resolved" && to === "active"))
          add("reopened", null, `s${index}`);
        else if (to !== "" && to !== from) add("state-changed", to, `s${index}`);
      } else if (field === "assignedTo") {
        if (from !== "" && from !== "closed") add("unassigned", from, `u${index}`);
        if (to !== "" && to !== "closed") add("assigned", to, `a${index}`);
      } else if (field === "title" && to !== "") {
        add("renamed", to, `t${index}`);
      }
    }
  }
  return events;
}

const sameAccount = (user: ZentaoApi.ZentaoUser | null | undefined, account: string) =>
  (user?.account ?? "").trim().toLowerCase() === account.trim().toLowerCase();

/**
 * The API write that moves a bug to the named state, or null when ZenTao's model refuses the
 * transition: only an active bug resolves, only a resolved one closes. Confirming and reopening
 * ride separate web routes, so they are not patches.
 */
function movePatch(
  bug: ZentaoApi.ZentaoBug,
  name: string,
  account: string,
): {
  readonly status?: "active" | "resolved" | "closed";
  readonly resolution?: string;
  readonly resolvedBy?: string;
  readonly closedBy?: string;
} | null {
  switch (name) {
    case "已解决":
      return bug.status === "active"
        ? { status: "resolved", resolution: "fixed", resolvedBy: account }
        : null;
    case "已关闭":
      return bug.status === "resolved" ? { status: "closed", closedBy: account } : null;
    default:
      return null;
  }
}

/** Why the move to a state was refused, said the way ZenTao's workflow says it. */
const REFUSALS: Record<string, string> = {
  已确认: "Only an active Zentao bug can be confirmed.",
  已解决: "Only an active Zentao bug can be resolved.",
  已关闭: "Only a resolved Zentao bug can be closed.",
  激活: "Only a resolved or closed Zentao bug can go back to active.",
};

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, ZentaoApi.ZentaoApi> =
  Effect.gen(function* () {
    const zentao = yield* ZentaoApi.ZentaoApi;

    const notFound = (operation: string) =>
      ZentaoApi.fail(
        operation,
        "not-found",
        "Zentao has no bug by that id, or this account cannot see it.",
      );

    const requireBugId = (operation: string, key: string) => {
      const trimmed = key.trim();
      return /^[1-9]\d*$/u.test(trimmed)
        ? Effect.succeed(trimmed)
        : Effect.fail(notFound(operation));
    };

    const requireProductId = (operation: string, scope: string) => {
      const trimmed = scope.trim();
      return /^[1-9]\d*$/u.test(trimmed)
        ? Effect.succeed(trimmed)
        : Effect.fail(
            ZentaoApi.fail(
              operation,
              "failed",
              `A Zentao binding names a product id, not "${scope.trim()}".`,
            ),
          );
    };

    const api: StandaloneIssueTrackerApi = {
      kind: ZentaoApi.KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      // A ZenTao bug page (`/bug-view-123.html`) names no product, so a URL alone cannot fill
      // the scope a link needs; pasted links stay inert.
      parseIssueUrl: () => null,

      probeCredential: (credential) =>
        Effect.all([zentao.viewer(credential), zentao.products(credential)], {
          concurrency: 2,
        }).pipe(
          // Self-hosted instances drop connections intermittently; one clean retry vets a
          // credential that a single flaked read would otherwise reject.
          Effect.retry({ times: 2, schedule: Schedule.spaced("1 second") }),
          Effect.flatMap(([me, products]) => {
            // The product list omits a project's own shadow products, yet those carry bugs the
            // account is assigned; the viewer's visible ids fill the gap, one read per missing id.
            const listed = new Set(products.map((product) => product.id));
            const missing = (me.view?.products ?? "")
              .split(",")
              .map((id) => Number.parseInt(id.trim(), 10))
              .filter((id) => Number.isSafeInteger(id) && !listed.has(id));
            return Effect.forEach(
              missing,
              (id) => zentao.product(id, credential).pipe(Effect.orElseSucceed(() => null)),
              { concurrency: 8 },
            ).pipe(
              Effect.map((recovered) => {
                const scopes = [...products, ...recovered.filter((found) => found !== null)];
                return {
                  account: me.account,
                  workspace: URL.parse(ZentaoApi.siteOrigin(credential.fields["site"] ?? "") ?? "")
                    ?.hostname,
                  scopes: scopes.flatMap((product) =>
                    product.name.trim() === ""
                      ? []
                      : [{ key: String(product.id), name: product.name.trim() }],
                  ),
                };
              }),
            );
          }),
          // A bound probe keeps one flaky instance from holding the settings list open for
          // minutes; a refresh retries it.
          Effect.timeout("90 seconds"),
          Effect.mapError((error) =>
            Cause.isTimeoutError(error)
              ? ZentaoApi.fail("probe", "failed", "Zentao took too long to answer; try again.")
              : error,
          ),
        ),

      getViewer: () => zentao.viewer().pipe(Effect.map((me) => me.account)),

      listIssues: Effect.fn("ZentaoIssueTracker.listIssues")(function* (input) {
        const productId = yield* requireProductId("listIssues", input.scope);
        const origin = yield* zentao.origin;
        // ZenTao filters by the signed-in account on the server (`assigntome`, `openedbyme`);
        // a named assignee or `mentioned` narrows after paging instead. The person browse types
        // return open and closed together, so the state check still runs on every page.
        const serverPerson =
          input.assignee === undefined && input.involvement === "assigned"
            ? "assigntome"
            : input.assignee === undefined && input.involvement === "authored"
              ? "openedbyme"
              : undefined;
        const viewer = input.involvement === "all" ? null : input.viewer;
        const status = serverPerson ?? (input.state === "open" ? undefined : "all");
        const order = input.sort === "created" ? "openedDate_desc" : "lastEditedDate_desc";
        const keeps = (bug: ZentaoApi.ZentaoBug) => {
          if (input.state === "closed" && !isClosed(bug.status)) return false;
          if (input.state === "open" && serverPerson !== undefined && isClosed(bug.status)) {
            return false;
          }
          const assignee = assigneeOf(bug);
          if (input.assignee !== undefined && !sameAccount(assignee, input.assignee)) return false;
          if (serverPerson !== undefined) return true;
          switch (input.involvement) {
            case "all":
              return true;
            case "assigned":
              return assignee !== null && sameAccount(assignee, viewer!);
            case "authored":
              return sameAccount(bug.openedBy, viewer!);
            case "mentioned":
              return (bug.mailto ?? []).some((person) => sameAccount(person, viewer!));
          }
        };
        // The cursor is a server page number; every page re-runs the filter, so nothing skips.
        let next: number | null = /^\d+$/u.test(input.cursor ?? "") ? Number(input.cursor) : 1;
        const items: TrackerIssueSummary[] = [];
        for (
          let read = 0;
          read < ZentaoApi.MAX_PAGES && next !== null && items.length < input.limit;
          read += 1
        ) {
          const answer: {
            readonly bugs: ReadonlyArray<ZentaoApi.ZentaoBug>;
            readonly total: number;
          } = yield* zentao.listBugs({
            productId,
            status,
            order,
            page: next,
            limit: ZentaoApi.PAGE,
          });
          items.push(...answer.bugs.filter(keeps).map((bug) => toSummary(bug, origin)));
          next = next * ZentaoApi.PAGE < answer.total ? next + 1 : null;
        }
        return {
          items: items.slice(0, input.limit),
          nextCursor: next === null ? null : String(next),
        };
      }),

      getIssue: Effect.fn("ZentaoIssueTracker.getIssue")(function* (input) {
        const key = yield* requireBugId("getIssue", input.key);
        const [origin, bug, viewer] = yield* Effect.all(
          [
            zentao.origin,
            zentao.getBug(key),
            zentao.viewer().pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 3 },
        );
        const offset = zoneOffset(bug);
        const comments = toComments(bug, origin, offset);
        return {
          ...toSummary(bug, origin, comments.length),
          body: htmlToMarkdown(bug.steps ?? "", origin),
          viewer: viewer === null ? null : viewer.account,
          viewerPermissions: VIEWER_PERMISSIONS,
          states: statesOf(bug),
          comments: comments.slice(0, COMMENTS_PAGE),
          commentsCursor: comments.length > COMMENTS_PAGE ? String(COMMENTS_PAGE) : null,
          events: toEvents(bug, offset),
          linkedPullRequests: [],
        };
      }),

      setState: Effect.fn("ZentaoIssueTracker.setState")(function* (input) {
        const key = yield* requireBugId("setState", input.key);
        const name = input.state.trim();
        const target = stateName(name);
        if (target === undefined) {
          return yield* ZentaoApi.fail(
            "setState",
            "failed",
            `"${name}" is not a state this tracker offers.`,
          );
        }
        const bug = yield* zentao.getBug(key);
        if (target === "已确认") {
          if (bug.status !== "active") {
            return yield* ZentaoApi.fail("setState", "failed", REFUSALS[target]!);
          }
          yield* zentao.confirmBug(key);
        } else if (target === "激活") {
          // Reopening rides the web activate page: it is what bumps ZenTao's reopened counter,
          // and the API PUT cannot write that field.
          if (bug.status === "active") {
            return yield* ZentaoApi.fail("setState", "failed", REFUSALS[target]!);
          }
          const me = yield* zentao.viewer();
          yield* zentao.activateBug(key, me.account);
        } else {
          const account = yield* zentao.viewer().pipe(Effect.map((me) => me.account));
          const patch = movePatch(bug, target, account);
          if (patch === null) {
            return yield* ZentaoApi.fail("setState", "failed", REFUSALS[target]!);
          }
          yield* zentao.updateBug(key, patch);
        }
        // The writes answer with the bug as it was, and a refused move answers HTTP 200, so the
        // read-back is the only proof the move took.
        const after = yield* zentao.getBug(key);
        if (toState(after).name !== target) {
          return yield* ZentaoApi.fail(
            "setState",
            "failed",
            "Zentao did not apply the move; the bug stayed where it was.",
          );
        }
      }),

      getIssueLink: Effect.fn("ZentaoIssueTracker.getIssueLink")(function* (input) {
        const key = yield* requireBugId("getIssueLink", input.key);
        const [origin, bug] = yield* Effect.all([zentao.origin, zentao.getBug(key)], {
          concurrency: 2,
        });
        return { title: bug.title, url: bugUrl(origin, bug.id), displayKey: `#${bug.id}` };
      }),

      getComments: Effect.fn("ZentaoIssueTracker.getComments")(function* (input) {
        const key = yield* requireBugId("getComments", input.key);
        const startAt = /^\d+$/u.test(input.cursor) ? Number(input.cursor) : 0;
        const [origin, bug] = yield* Effect.all([zentao.origin, zentao.getBug(key)], {
          concurrency: 2,
        });
        const comments = toComments(bug, origin, zoneOffset(bug));
        const slice = comments.slice(startAt, startAt + COMMENTS_PAGE);
        return {
          comments: slice,
          nextCursor:
            slice.length > 0 && startAt + slice.length < comments.length
              ? String(startAt + slice.length)
              : null,
        };
      }),

      listCandidates: (input) =>
        zentao.users().pipe(
          Effect.map((people) => ({
            labels: [],
            assignees: people.flatMap((person) => {
              const account = person.account.trim();
              if (account === "") return [];
              const named =
                input.query === undefined ||
                account.toLowerCase().includes(input.query.toLowerCase()) ||
                (person.realname ?? "").toLowerCase().includes(input.query.toLowerCase());
              return named
                ? [
                    {
                      id: account,
                      login: account,
                      name: person.realname?.trim() || account,
                      avatarUrl: person.avatar?.trim() || null,
                    },
                  ]
                : [];
            }),
            assigneeSearch: false,
            truncated: people.length >= ZentaoApi.PAGE * ZentaoApi.MAX_PAGES,
          })),
        ),
    };
    return api;
  });
