// drop postgres tables
// reset redis cache
import { config } from "../../src/config";
import { createClient } from "redis";
import { Pool } from "pg";
import { Logger } from "../../src/utils/logger";

export async function resetRedis() {
    if (config?.redis?.enabled && config.mode === "test") {
        const client = createClient(config.redis);
        await client.connect();
        try {
            await client.flushAll();
        } finally {
            await client.quit();
        }
    }
}
export async function resetPostgres() {
    if (process.env.TEST_POSTGRES && config.mode == "test" && config.postgres) {
        const database = config.postgres.db;
        if (!/^bsb_test_[a-z0-9_]+$/.test(database)) {
            throw new Error("Postgres tests require an isolated database named bsb_test_*");
        }
        const pool = new Pool({ ...config.postgres, database: "postgres" });
        try {
            await pool.query(`DROP DATABASE IF EXISTS "${database}"`);
        } finally {
            await pool.end().catch((err) => Logger.error(`closing db (postgres): ${err}`));
        }
    }
}
