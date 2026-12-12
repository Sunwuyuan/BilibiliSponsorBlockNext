import { db } from "../../databases/databases";
import { QueryExecutor } from "../../databases/transaction";

// Archived segments keep their moderation flag. Rows with no remaining metadata keep their recorded impact.
export async function dailyImpactVisibility(connection: QueryExecutor | undefined, user?: string) {
    const filter = 'WHERE "shadowHidden" = 1' + (user ? ' AND "userID" = ?' : '');
    const sql = `SELECT "UUID" FROM public."sponsorTimes" ${filter}
        UNION ALL SELECT "UUID" FROM public."archivedSponsorTimes" ${filter}`;
    const params = user ? [user, user] : [];
    if (connection) return { predicate: `"segment_uuid" NOT IN (${sql})`, params };

    // SQLite CI holds public and private data on separate handles.
    const rows = await db.prepare("all", sql, params);
    return {
        predicate: '"segment_uuid" NOT IN (SELECT value FROM json_each(?))',
        params: [JSON.stringify(rows.map((row: { UUID: string }) => row.UUID))],
    };
}
