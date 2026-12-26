import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";

export class GuestMessageAutoRunReactor extends Context.Service<
  GuestMessageAutoRunReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/GuestMessageAutoRunReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  // Messages this process has already dispatched, so a later share update (redeem, another
  // submit, the share closing) never re-runs them. Process loss drops the set, but a crash
  // between the submit and the dispatch loses the wake the same way an owner's Send click
  // does; the message stays `sent` with no turn, which the guest sees as silence.
  const dispatched = new Set<string>();

  const runGuestMessage = Effect.fnUntraced(function* (
    threadId: ThreadId,
    guestMessageId: GuestMessageId,
  ) {
    const key = `${threadId}:${guestMessageId}`;
    if (dispatched.has(key)) return;
    dispatched.add(key);
    const commandId = CommandId.make(`server:guest-message-auto-run:${threadId}:${guestMessageId}`);
    const messageId = MessageId.make(
      `message:guest-message-auto-run:${threadId}:${guestMessageId}`,
    );
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        guestMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) => {
          dispatched.delete(key);
          return Effect.logWarning("running an autoRun guest message failed", {
            threadId,
            guestMessageId,
            cause,
          });
        }),
      );
  });

  // Runs for every domain event; most return before any work is needed. The decider marks an
  // autoRun share's message `sent` as it stores it, and this runs it — but only the ones this
  // process has not dispatched yet, not every `sent` message the share has ever held.
  const handle: GuestMessageAutoRunReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "thread.guest-share-updated") return;
      const share = event.payload.guestShare;
      if (share?.autoRun !== true) return;
      const waiting = share.messages.filter((message) => message.status === "sent");
      for (const message of waiting) {
        yield* runGuestMessage(event.threadId, message.id);
      }
    },
  );

  const start: GuestMessageAutoRunReactor["Service"]["start"] = Effect.fn(
    "GuestMessageAutoRunReactor.start",
  )(function* () {
    // One lock per thread: a guest can submit twice in quick succession, and the two updates
    // must not race each other's reads of which messages still need dispatching.
    const perThread = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        perThread.run(event.threadId, handle(event)),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("guest message auto-run event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies GuestMessageAutoRunReactor["Service"];
});

export const layer = Layer.effect(GuestMessageAutoRunReactor, make);
