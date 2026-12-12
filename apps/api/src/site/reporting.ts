import { Pool, QueryResultRow } from "pg";

// The reporting role only has access to public site data and reporting views.
export const reportingEnabled = Boolean(process.env.POSTGRES_DB && process.env.POSTGRES_USER && process.env.STATS_DATA_FILE);
const pool = new Pool({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT || 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.DB_PASSWORD,
    max: 3,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 90000,
    application_name: "bsb-site",
    options: "-c default_transaction_read_only=on -c search_path=browser_reporting,public",
});
export async function rows(sql: string, params: unknown[] = []): Promise<QueryResultRow[]> {
    return (await pool.query(sql, params)).rows;
}

export function pageBounds(value: unknown, total: number, size = 25) {
    const pages = Math.max(1, Math.ceil(total / size));
    const requested = Number(value || 1);
    const number = Number.isInteger(requested) ? (requested < 1 || requested > pages ? pages : requested) : 1;
    return { number, pages, offset: (number - 1) * size };
}
