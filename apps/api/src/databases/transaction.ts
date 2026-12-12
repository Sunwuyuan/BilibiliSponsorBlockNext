import { db } from "./databases";
import { IDatabase } from "./IDatabase";
import { Postgres } from "./Postgres";

export type QueryExecutor = Pick<IDatabase, "prepare">;

export function withTransaction<T>(work: (connection?: QueryExecutor) => Promise<T>): Promise<T> {
    // Retain the legacy SQLite test path; cross-schema atomicity requires PostgreSQL.
    if (!(db instanceof Postgres)) return work();

    return db.transaction((client) =>
        work({
            async prepare(type, query, params = []) {
                let index = 0;
                const result = await client.query(
                    query.replace(/\?/g, () => `$${++index}`),
                    params,
                );
                if (type === "get") return result.rows[0];
                if (type === "all") return result.rows;
            },
        }),
    );
}
