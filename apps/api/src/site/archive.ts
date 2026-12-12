import { Pool } from "pg";

// Existing installations can keep a second copy in the analytics database.
const archive = process.env.ANALYTICS_DB_NAME
    ? new Pool({
          host: process.env.ANALYTICS_DB_HOST || process.env.POSTGRES_HOST,
          port: Number(process.env.ANALYTICS_DB_PORT || process.env.POSTGRES_PORT || 5432),
          database: process.env.ANALYTICS_DB_NAME,
          user: process.env.ANALYTICS_DB_USER || process.env.POSTGRES_USER,
          password: process.env.ANALYTICS_DB_PASSWORD || process.env.DB_PASSWORD,
          max: 1,
          connectionTimeoutMillis: 5000,
      })
    : null;

export async function readArchive() {
    if (!archive) return null;
    return (
        await archive.query(`SELECT payload || jsonb_build_object(
        'activity',coalesce((SELECT jsonb_agg(payload ORDER BY date) FROM stats_daily),'[]'),
        'skipSnapshots',coalesce((SELECT jsonb_agg(payload ORDER BY source_updated_at) FROM stats_hourly_snapshot),'[]')) AS snapshot
        FROM stats_state WHERE id=1`)
    ).rows[0]?.snapshot;
}

export async function storeArchive(doc: Record<string, any>) {
    if (!archive) return;
    const { activity, skipSnapshots, ...state } = doc;
    const client = await archive.connect();
    try {
        await client.query("BEGIN");
        const result = await client.query(
            `INSERT INTO stats_state(id,source_updated_at,generated_at,payload) VALUES(1,$1,$2,$3)
            ON CONFLICT(id) DO UPDATE SET source_updated_at=excluded.source_updated_at,generated_at=excluded.generated_at,payload=excluded.payload
            WHERE stats_state.source_updated_at <= excluded.source_updated_at`,
            [doc.sourceUpdatedAt, doc.generatedAt, state],
        );
        if (!result.rowCount) throw Error("Statistics archive contains a newer snapshot");
        await client.query(
            `INSERT INTO stats_daily(date,payload) SELECT (v->>'date')::date,v FROM jsonb_array_elements($1) AS v
            ON CONFLICT(date) DO UPDATE SET payload=excluded.payload`,
            [JSON.stringify(activity)],
        );
        await client.query(
            `INSERT INTO stats_hourly_snapshot(source_updated_at,captured_at,payload)
            SELECT v->>'sourceUpdatedAt',v->>'capturedAt',v FROM jsonb_array_elements($1) AS v
            ON CONFLICT(source_updated_at) DO UPDATE SET captured_at=excluded.captured_at,payload=excluded.payload`,
            [JSON.stringify(skipSnapshots)],
        );
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}
