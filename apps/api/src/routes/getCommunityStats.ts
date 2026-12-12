import { dailyImpactVisibility } from "../service/segment/dailyImpactVisibility";
import { Request, Response } from "express";
import { config } from "../config";
import { db, privateDB } from "../databases/databases";
import { Postgres } from "../databases/Postgres";
import { withTransaction } from "../databases/transaction";
import { setContributionCacheHeaders } from "../service/cloudflareCache";
import { QueryCacher } from "../utils/queryCacher";
import { Logger } from "../utils/logger";
import { contributionDate, contributionStatsAvailable } from "./getContributionStats";

const pending = new Map<string, Promise<object>>();
let activeReads = 0;
export const communityStatsKey = (now: number, coverage: string): string =>
    `community.stats.v4.YouTube.${Math.floor(now / 300000)}.${Date.parse(coverage)}`;

// Imported segments may use internal IDs such as PORT rather than a public user hash.
const publicContributor = (column: string, postgres: boolean): string =>
    postgres ? `${column} ~ '^[a-f0-9]{64}$'` : `(length(${column}) = 64 AND ${column} NOT GLOB '*[^a-f0-9]*')`;

function readCommunity(now: number, coverage: string): Promise<object> {
    const today = contributionDate(now);
    const start = Date.parse(`${today}T00:00:00+08:00`);
    return withTransaction(async (connection) => {
        if (connection) {
            await connection.prepare("run", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
            await connection.prepare("run", "SET LOCAL statement_timeout = '3s'");
        }
        const primary = connection ?? db;
        const secret = connection ?? privateDB;
        const visibility = await dailyImpactVisibility(connection);
        const totals = await secret.prepare(
            "get",
            `SELECT COALESCE(SUM("skip_count"),0) AS "skips",
            COALESCE(SUM("saved_ms"),0) AS "savedMs", COUNT(DISTINCT CASE WHEN ${publicContributor('"contributor_public_id"', !!connection)} THEN "contributor_public_id" END) AS "contributors"
            FROM private."segment_daily_stats" WHERE "stat_date" = ? AND "service" = 'YouTube'
            AND "action_type" = 'skip' AND "skip_count" > 0 AND ${visibility.predicate}`,
            [today, ...visibility.params],
        );
        let saved: any[];
        let segments: any[];
        if (connection) {
            saved = await primary.prepare(
                "all",
                `SELECT d."contributor_public_id" AS "publicUserID",
                SUM(d."skip_count") AS "skips", SUM(d."saved_ms") AS "savedMs"
                FROM private."segment_daily_stats" d JOIN public."sponsorTimes" s ON s."UUID" = d."segment_uuid"
                AND s."userID" = d."contributor_public_id" AND s."service" = d."service"
                WHERE d."stat_date" = ? AND d."service" = 'YouTube' AND d."action_type" = 'skip'
                AND ${publicContributor('d."contributor_public_id"', true)}
                AND d."skip_count" > 0 AND s."actionType" = 'skip' AND s."hidden" = 0
                AND s."shadowHidden" = 0 AND s."votes" > -2
                GROUP BY d."contributor_public_id"
                ORDER BY "savedMs" DESC, "skips" DESC, "publicUserID" ASC LIMIT 5`,
                [today],
            );
            segments = await primary.prepare(
                "all",
                `WITH totals AS (
                SELECT "segment_uuid", "contributor_public_id", SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
                FROM private."segment_daily_stats" WHERE "stat_date"=? AND "service"='YouTube' AND "action_type"='skip'
                GROUP BY "segment_uuid", "contributor_public_id" HAVING SUM("skip_count") > 0
            ), ranked AS (
                SELECT s."UUID" AS "uuid", s."videoID", s."cid", s."startTime", s."endTime", s."category", t."skips", t."savedMs"
                FROM totals t JOIN public."sponsorTimes" s ON s."UUID"=t."segment_uuid" AND s."userID"=t."contributor_public_id"
                WHERE s."service"='YouTube' AND s."actionType"='skip' AND s."hidden"=0 AND s."shadowHidden"=0 AND s."votes">-2
                ORDER BY t."skips" DESC, t."savedMs" DESC, s."UUID" ASC LIMIT 10
            ) SELECT r.*, v."part", v."title" FROM ranked r LEFT JOIN public."videoInfo" v ON v."videoID"=r."videoID" AND v."cid"=r."cid"
                ORDER BY r."skips" DESC, r."savedMs" DESC, r."uuid" ASC`,
                [today],
            );
        } else {
            // Legacy SQLite CI retains its separate connections.
            const visible = new Map(
                (
                    await primary.prepare(
                        "all",
                        `SELECT s."UUID" AS "uuid", s."userID", s."videoID", s."cid", s."startTime", s."endTime", s."category", v."part", v."title"
                FROM public."sponsorTimes" s LEFT JOIN public."videoInfo" v ON v."videoID"=s."videoID" AND v."cid"=s."cid"
                WHERE s."service"='YouTube' AND s."actionType"='skip' AND s."hidden"=0 AND s."shadowHidden"=0 AND s."votes">-2`,
                    )
                ).map((row: any) => [row.uuid, row]),
            );
            const rows = await secret.prepare(
                "all",
                `SELECT "segment_uuid", "contributor_public_id", "skip_count", "saved_ms"
                FROM private."segment_daily_stats" WHERE "stat_date"=? AND "service"='YouTube' AND "action_type"='skip' AND "skip_count">0`,
                [today],
            );
            const grouped = new Map<string, { publicUserID: string; skips: number; savedMs: number }>();
            const bySegment = new Map<string, any>();
            for (const row of rows) {
                const metadata = visible.get(row.segment_uuid) as any;
                if (!metadata || metadata.userID !== row.contributor_public_id) continue;
                const segment = bySegment.get(row.segment_uuid) ?? { ...metadata, skips: 0, savedMs: 0 };
                segment.skips += Number(row.skip_count);
                segment.savedMs += Number(row.saved_ms);
                bySegment.set(row.segment_uuid, segment);
                if (!/^[a-f0-9]{64}$/.test(row.contributor_public_id)) continue;
                const value = grouped.get(row.contributor_public_id) ?? { publicUserID: row.contributor_public_id, skips: 0, savedMs: 0 };
                value.skips += Number(row.skip_count);
                value.savedMs += Number(row.saved_ms);
                grouped.set(value.publicUserID, value);
            }
            segments = [...bySegment.values()]
                .sort((a, b) => b.skips - a.skips || b.savedMs - a.savedMs || a.uuid.localeCompare(b.uuid))
                .slice(0, 10);
            saved = [...grouped.values()]
                .sort((a, b) => b.savedMs - a.savedMs || b.skips - a.skips || a.publicUserID.localeCompare(b.publicUserID))
                .slice(0, 5);
        }
        const submitted = await primary.prepare(
            "all",
            `SELECT "userID" AS "publicUserID", COUNT(*) AS "submissions",
            COUNT(DISTINCT "videoID") AS "videos" FROM public."sponsorTimes"
            WHERE "service"='YouTube' AND "timeSubmitted">=? AND "timeSubmitted"<=?
            AND "hidden"=0 AND "shadowHidden"=0 AND "votes">-2
            AND ${publicContributor('"userID"', !!connection)}
            GROUP BY "userID" ORDER BY "submissions" DESC, "videos" DESC, "publicUserID" ASC LIMIT 5`,
            [start, now],
        );
        const ids = [...new Set([...saved, ...submitted].map((row: any) => row.publicUserID))];
        const names = ids.length
            ? await primary.prepare(
                  "all",
                  `SELECT "userID", "userName" FROM public."userNames"
            WHERE "userID" IN (${ids.map(() => "?").join(",")})`,
                  ids,
              )
            : [];
        const byUser = new Map(names.map((row: any) => [row.userID, row.userName]));
        const name = (id: string): string =>
            String(byUser.get(id) || "")
                .trim()
                .slice(0, 512) || id;
        return {
            apiVersion: 1,
            today,
            timezone: "Asia/Shanghai",
            generatedAt: new Date(now).toISOString(),
            collectionStartedAt: coverage,
            totals: { skips: Number(totals.skips), savedMs: Number(totals.savedMs), contributors: Number(totals.contributors) },
            topSegments: segments.map((r) => ({
                uuid: r.uuid,
                videoID: r.videoID,
                cid: r.cid,
                startTime: Number(r.startTime),
                endTime: Number(r.endTime),
                category: r.category,
                skips: Number(r.skips),
                savedMs: Number(r.savedMs),
                title: typeof r.title === "string" ? r.title.slice(0, 300) : null,
                part: Number.isInteger(Number(r.part)) && Number(r.part) > 0 ? Number(r.part) : null,
            })),
            topSaved: saved.map((r) => ({
                publicUserID: r.publicUserID,
                userName: name(r.publicUserID),
                skips: Number(r.skips),
                savedMs: Number(r.savedMs),
            })),
            topSubmissions: submitted.map((r: any) => ({
                publicUserID: r.publicUserID,
                userName: name(r.publicUserID),
                submissions: Number(r.submissions),
                videos: Number(r.videos),
            })),
        };
    });
}

export async function getCommunityStats(_req: Request, res: Response): Promise<Response> {
    setContributionCacheHeaders(res);
    if (!contributionStatsAvailable()) return res.status(503).send({ error: "community_stats_unavailable" });
    const now = Date.now();
    const end = (Math.floor(now / 300000) + 1) * 300000;
    const coverage = config.contributionStats.collectionStartedAt;
    const key = communityStatsKey(now, coverage);
    let task = pending.get(key);
    if (task === undefined) {
        if (pending.size >= 2) return res.status(503).set("Retry-After", "5").send({ error: "community_stats_busy" });
        task = QueryCacher.get(
            async () => {
                if (activeReads >= 1) throw new Error("community_stats_busy");
                if (db instanceof Postgres) {
                    const pool = db.getStats().pool;
                    if (pool.idle === 0 && pool.total >= (config.postgres.max || 10)) throw new Error("community_stats_busy");
                }
                activeReads++;
                try {
                    return await readCommunity(now, coverage);
                } finally {
                    activeReads--;
                }
            },
            key,
            Math.max(1, Math.floor((end - now) / 1000)),
        );
        pending.set(key, task);
    }
    try {
        const result = await task;
        setContributionCacheHeaders(res, Math.max(0, Math.floor((end - Date.now()) / 1000)));
        return res.send(result);
    } catch {
        Logger.warn("Community statistics unavailable");
        return res.status(503).set("Retry-After", "5").send({ error: "community_stats_temporarily_unavailable" });
    } finally {
        if (pending.get(key) === task) pending.delete(key);
    }
}
