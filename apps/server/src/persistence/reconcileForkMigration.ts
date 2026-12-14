import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Maple recorded its scheduled-task precheck migration at 120, then 131, then 134 before the
// feature was dropped and upstream took those ids. The migrator skips every id up to the highest
// recorded one regardless of name, so the upstream migration at that id would never run.
const FORK_MIGRATIONS: ReadonlyMap<number, string> = new Map([
  [120, "ScheduledTaskPrecheck"],
  [131, "ScheduledTaskPrecheck"],
  [134, "ScheduledTaskPrecheck"],
]);

const isForkRow = (row: MigrationRow) => FORK_MIGRATIONS.get(row.id) === row.name;

// The migrator skips every id at or below the highest recorded one, so a fork row can only be
// dropped when it sits above every row this build knows; dropping one below them would leave a
// gap the migrator can never fill.
const forkRows = (history: ReadonlyArray<MigrationRow>, throughId: number) => {
  const highestKnown = history.reduce(
    (highest, row) => (isForkRow(row) ? highest : Math.max(highest, row.id)),
    0,
  );
  return history.filter((row) => row.id <= throughId && row.id > highestKnown && isForkRow(row));
};

/** The history without the fork's own migrations, or the same history when it has none. */
export function reconciledForkHistory(
  history: ReadonlyArray<MigrationRow>,
  throughId: number,
): ReadonlyArray<MigrationRow> {
  const dropped = new Set(forkRows(history, throughId).map(({ id }) => id));
  return dropped.size === 0 ? history : history.filter(({ id }) => !dropped.has(id));
}

export const reconcileForkMigration = Effect.fn("reconcileForkMigration")(function* (
  throughId: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      for (const { id, name } of forkRows(
        rows.map((row) => ({ id: row.migration_id, name: row.name })),
        throughId,
      )) {
        yield* sql`
          DELETE FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}
        `;
      }
    }),
  );
});
