import assert from "assert";
import fs from "fs";
import { Client } from "pg";
import { config } from "../../src/config";

describe("contribution schema migration", () => {
    for (const precreated of [false, true])
        it(`preserves collected rows with index precreated=${precreated}`, async function () {
            if (!config.postgres?.enabled) return this.skip();
            assert.equal(config.mode, "test");
            const client = new Client({ ...config.postgres, database: config.postgres.db });
            await client.connect();
            const schema = `contribution_migration_${Math.random().toString(36).slice(2)}`;
            let created = false;
            try {
                await client.query(`CREATE SCHEMA "${schema}"`);
                created = true;
                await client.query(`SET search_path TO "${schema}"`);
                await client.query("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT); INSERT INTO config VALUES ('version','16')");
                await client.query(
                    "CREATE TABLE segment_daily_stats (LIKE private.segment_daily_stats INCLUDING DEFAULTS INCLUDING CONSTRAINTS)",
                );
                await client.query(
                    `INSERT INTO segment_daily_stats VALUES ('2026-10-30','YouTube','migration-segment','owner','sponsor','skip',12,34000,1)`,
                );
                if (precreated)
                    await client.query(
                        "CREATE INDEX segment_daily_stats_contributor_date ON segment_daily_stats (contributor_public_id,service,stat_date)",
                    );
                await client.query(fs.readFileSync("databases/_upgrade_private_17.sql", "utf8"));
                assert.equal((await client.query("SELECT value FROM config WHERE key='version'")).rows[0].value, "17");
                assert.equal(Number((await client.query("SELECT skip_count FROM segment_daily_stats")).rows[0].skip_count), 12);
                const index = await client.query(
                    `SELECT indisvalid FROM pg_index WHERE indexrelid = 'segment_daily_stats_contributor_date'::regclass`,
                );
                assert.equal(index.rows[0].indisvalid, true);
            } finally {
                await client.query("ROLLBACK");
                if (created) await client.query(`DROP SCHEMA "${schema}" CASCADE`);
                await client.end();
            }
        });
});
