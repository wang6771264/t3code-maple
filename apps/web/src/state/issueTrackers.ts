import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import { createIssueTrackerEnvironmentAtoms } from "@t3tools/client-runtime/state/issue-trackers";
import type { EnvironmentId, IssueTrackerConnection } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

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
