import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ScheduledTaskError,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerActivation, withoutParentSpan } from "../serverActivation.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const scheduledTaskServiceEffect = Effect.flatMap(
  ScheduledTaskService.ScheduledTaskService,
  (service) => Effect.succeed(service),
);
type ScheduledTaskServiceType = [typeof scheduledTaskServiceEffect] extends [
  Effect.Effect<infer Service, infer _Error, infer _Requirements>,
]
  ? Service
  : never;

const input = {
  commandId: "precheck-interval",
  title: "Poll for work",
  prompt: "Run the queued work.",
  enabled: true,
  projectId: "project-precheck" as ProjectId,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

interface HarnessRefs {
  readonly capturedRuns: Ref.Ref<ReadonlyMap<string, Effect.Effect<void>>>;
  readonly launchCount: Ref.Ref<number>;
}

/** The layer under test, with the scheduler captured so tests fire due runs on demand. */
const harnessLayer = (
  runner: { readonly code: number | null; readonly timedOut: boolean; readonly stdout: string },
  refs: HarnessRefs,
) => {
  const schedulerLayer = Layer.effect(
    Scheduler.Scheduler,
    Effect.succeed(
      Scheduler.Scheduler.of({
        register: <E, R>(
          name: string,
          runDueWork: Effect.Effect<void, E, R>,
        ): Effect.Effect<void, never, R | Scope.Scope> =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R | Scope.Scope>();
            const run = runDueWork.pipe(
              withoutParentSpan,
              Effect.provideContext(context),
              Effect.orDie,
            ) as Effect.Effect<void>;
            yield* Ref.update(refs.capturedRuns, (current) => new Map(current).set(name, run));
          }),
      }),
    ),
  );
  return ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: () =>
            Ref.update(refs.launchCount, (count) => count + 1).pipe(
              Effect.as({ threadId: ThreadId.make("thread:precheck") } as never),
            ),
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedNone,
        }),
        Layer.mock(ProcessRunner.ProcessRunner)({
          run: () =>
            Effect.succeed({
              stdout: runner.stdout,
              stderr: "",
              code: runner.code === null ? null : ExitCode(runner.code),
              timedOut: runner.timedOut,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
        schedulerLayer,
      ),
    ),
  );
};

const makeTest = (
  runner: { readonly code: number | null; readonly timedOut: boolean; readonly stdout: string },
  body: (deps: {
    readonly service: ScheduledTaskServiceType;
    readonly runDueTasks: Effect.Effect<void>;
    readonly launchCount: Ref.Ref<number>;
  }) => Effect.Effect<void, ScheduledTaskError | Schema.SchemaError>,
) =>
  Effect.gen(function* () {
    const capturedRuns = yield* Ref.make<ReadonlyMap<string, Effect.Effect<void>>>(new Map());
    const launchCount = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const runDueTasks = (yield* Ref.get(capturedRuns)).get("scheduled-tasks");
      if (runDueTasks === undefined) {
        return yield* Effect.die("the scheduled-tasks routine was not registered");
      }
      yield* body({ service, runDueTasks, launchCount });
    }).pipe(
      Effect.provide(harnessLayer(runner, { capturedRuns, launchCount })),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  });

it.effect("a failing precheck skips the run and moves the schedule forward", () =>
  makeTest({ code: 1, timedOut: false, stdout: "waiting for work" }, (deps) =>
    Effect.gen(function* () {
      const { service, runDueTasks, launchCount } = deps;
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          precheck: { command: "exit 1" },
        }),
      );
      expect(created.task.nextRunAt).toBe("2026-11-01T08:01:00.000Z");

      yield* TestClock.adjust("61 seconds");
      yield* runDueTasks;

      const after = (yield* service.list()).tasks[0];
      assert.strictEqual(after?.lastRunStatus, "never");
      assert.strictEqual(after?.runCount, 0);
      assert.strictEqual(after?.nextRunAt, "2026-11-01T08:02:01.000Z");
      assert.strictEqual(after?.lastPrecheck?.exitCode, 1);
      assert.strictEqual(after?.lastPrecheck?.output, "waiting for work");
      assert.strictEqual(yield* Ref.get(launchCount), 0);

      // The precheck still gates every later occurrence until it passes.
      yield* TestClock.adjust("60 seconds");
      yield* runDueTasks;
      assert.strictEqual((yield* service.list()).tasks[0]?.nextRunAt, "2026-11-01T08:03:01.000Z");
      assert.strictEqual(yield* Ref.get(launchCount), 0);
    }),
  ),
);

it.effect("a passing precheck lets the scheduled run dispatch", () =>
  makeTest({ code: 0, timedOut: false, stdout: "3 items ready" }, (deps) =>
    Effect.gen(function* () {
      const { service, runDueTasks, launchCount } = deps;
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          precheck: { command: "exit 0" },
        }),
      );
      expect(created.task.nextRunAt).toBe("2026-11-01T08:01:00.000Z");

      yield* TestClock.adjust("61 seconds");
      yield* runDueTasks;

      const after = (yield* service.list()).tasks[0];
      assert.strictEqual(after?.lastRunStatus, "succeeded");
      assert.strictEqual(after?.runCount, 1);
      assert.strictEqual(after?.nextRunAt, "2026-11-01T08:02:01.000Z");
      assert.strictEqual(after?.lastPrecheck?.exitCode, 0);
      assert.strictEqual(after?.lastPrecheck?.output, "3 items ready");
      assert.strictEqual(yield* Ref.get(launchCount), 1);
    }),
  ),
);

it.effect("a timed-out precheck skips the run", () =>
  makeTest({ code: null, timedOut: true, stdout: "" }, (deps) =>
    Effect.gen(function* () {
      const { service, runDueTasks } = deps;
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          precheck: { command: "sleep 120", timeoutSeconds: 30 },
        }),
      );

      yield* TestClock.adjust("61 seconds");
      yield* runDueTasks;

      const after = (yield* service.list()).tasks[0];
      assert.strictEqual(after?.lastRunStatus, "never");
      assert.strictEqual(after?.runCount, 0);
      assert.strictEqual(after?.nextRunAt, "2026-11-01T08:02:01.000Z");
      assert.strictEqual(after?.lastPrecheck?.timedOut, true);
    }),
  ),
);

it.effect("a manual run reports a failed precheck without consuming the schedule", () =>
  makeTest({ code: 2, timedOut: false, stdout: "" }, (deps) =>
    Effect.gen(function* () {
      const { service } = deps;
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          precheck: { command: "exit 2" },
        }),
      );

      const result = yield* service.runNow({ id: created.task.id });
      assert.strictEqual(result.threadId, null);
      assert.strictEqual(result.task.lastRunStatus, "never");
      assert.strictEqual(result.task.runCount, 0);
      assert.strictEqual(result.task.nextRunAt, "2026-11-01T08:01:00.000Z");
      assert.strictEqual(result.task.lastPrecheck?.exitCode, 2);
    }),
  ),
);
