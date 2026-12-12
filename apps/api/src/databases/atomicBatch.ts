import { db } from "./databases";
import { AtomicStatement } from "./IDatabase";
import { Postgres } from "./Postgres";
import { Sqlite } from "./Sqlite";

export function supportsCidMigrationStorage(): boolean {
    return db instanceof Postgres || (db instanceof Sqlite && db.supportsAtomicBatch());
}

export async function executeAtomicBatch(statements: AtomicStatement[], stillOwned: () => Promise<boolean>): Promise<void> {
    if (!supportsCidMigrationStorage()) throw new Error("cid_migration_requires_persistent_storage");
    if (!(await stillOwned())) throw new Error("cid_migration_lease_lost");
    if (db instanceof Sqlite) {
        db.atomicBatch(statements);
        return;
    }
    await (db as Postgres).transaction(async (client) => {
        await client.query("SET LOCAL statement_timeout = '15s'");
        await client.query("SET LOCAL lock_timeout = '5s'");
        for (const statement of statements) {
            let index = 0;
            const result = await client.query(
                statement.query.replace(/\?/g, () => `$${++index}`),
                statement.params,
            );
            if (statement.expected && result.rows[0]?.[statement.expected.field] !== statement.expected.value) {
                throw new Error("cid_migration_snapshot_changed");
            }
        }
        if (!(await stillOwned())) throw new Error("cid_migration_lease_lost");
    });
}
