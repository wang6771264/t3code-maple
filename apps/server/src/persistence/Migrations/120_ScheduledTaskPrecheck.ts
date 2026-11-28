import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The precheck gate config, and the outcome of the last gate evaluation (pass or skip
  // reason) so the task list can show why a due task did not run.
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN precheck_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_precheck_json TEXT`;
});
