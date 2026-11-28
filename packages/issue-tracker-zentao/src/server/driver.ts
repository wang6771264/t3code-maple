import * as Effect from "effect/Effect";

import * as ZentaoApi from "./ZentaoApi.ts";
import * as ZentaoIssueTracker from "./ZentaoIssueTracker.ts";

/**
 * The ZenTao tracker over its own REST client. Needs the platform HttpClient, and the server's
 * `IssueTrackerHost` for the site, account and password saved in Settings.
 */
export const make = ZentaoIssueTracker.make.pipe(
  Effect.provideServiceEffect(ZentaoApi.ZentaoApi, ZentaoApi.make),
);
