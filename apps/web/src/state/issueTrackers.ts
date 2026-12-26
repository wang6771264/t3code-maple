import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import { createIssueTrackerEnvironmentAtoms } from "@t3tools/client-runtime/state/issue-trackers";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerConnection } from "@t3tools/contracts/issue";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";

export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);

const noKnownTrackers = Atom.make<IssueTrackerConnection[]>([]);

/**
 * Every tracker the named environments have announced, for naming and marking issues that only
 * carry a kind. Reads the connections each environment already publishes.
 */
export function useKnownTrackers(environmentIds: ReadonlyArray<EnvironmentId>) {
  const aggregate =
    environmentIds.length === 0
      ? noKnownTrackers
      : Atom.make((get) =>
          environmentIds.flatMap(
            (environmentId) =>
              selectEnvironmentQueryData(
                get(issueTrackerEnvironment.connections({ environmentId, input: {} })),
              )?.trackers ?? [],
          ),
        );
  return useAtomValue(aggregate);
}
