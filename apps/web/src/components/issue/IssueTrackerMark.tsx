import type { StandaloneIssueTrackerDescriptor } from "@t3tools/contracts/issue";
import { TicketIcon } from "lucide-react";

import type { Icon } from "../Icons";

type TrackerMark = NonNullable<StandaloneIssueTrackerDescriptor["mark"]>;

/** One component per mark, so a tracker's icon keeps its identity across renders and refetches. */
const markIcons = new Map<string, Icon>();

export function trackerMarkIcon(mark: TrackerMark | undefined): Icon {
  if (mark === undefined) return TicketIcon;
  const key = `${mark.viewBox}:${mark.d}`;
  let Icon = markIcons.get(key);
  if (Icon === undefined) {
    Icon = (props) => (
      <svg {...props} viewBox={`0 0 ${mark.viewBox} ${mark.viewBox}`} fill="none">
        <path fill="currentColor" d={mark.d} />
      </svg>
    );
    markIcons.set(key, Icon);
  }
  return Icon;
}
