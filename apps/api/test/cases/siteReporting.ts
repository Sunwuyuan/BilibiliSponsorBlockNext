import assert from "assert";
import { Pool } from "pg";
import { config } from "../../src/config";
import { activity } from "../../src/site/statisticsQueries";

describe("site statistics", function () {
    it("counts repeat contributors once in a rolling month and excludes system submissions", async function () {
        if (!config.postgres?.enabled) this.skip();
        const pool = new Pool({ ...config.postgres, database: config.postgres.db, max: 1 });
        const client = await pool.connect();
        try {
            await client.query('CREATE TEMP TABLE "sponsorTimes" ("userID" text, "timeSubmitted" bigint)');
            await client.query(`INSERT INTO "sponsorTimes" SELECT name, extract(epoch FROM instant::timestamptz)*1000
                FROM (VALUES ('alice','2024-01-01T16:00Z'),('alice','2024-01-03T12:00Z'),
                    ('bob','2024-01-02T12:00Z'),('PORT','2024-01-02T11:00Z')) v(name,instant)`);
            const { rows } = await client.query(activity, ["2024-02-02"]);
            assert.deepStrictEqual(rows[1], { date: "2024-01-02", dau: 2, mau30: 2, dailySubmissions: 2, cumulativeSubmissions: 2 });
            assert.equal(rows.at(-2).mau30, 1);
            assert.equal(rows.at(-1).mau30, 0);
            assert.equal(rows.at(-1).cumulativeSubmissions, 3);
        } finally {
            client.release();
            await pool.end();
        }
    });
});
