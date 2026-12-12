import { isUserBanned } from "../service/checkBan";
import { HashedUserID } from "../types/user.model";
import { Logger } from "../utils/logger";
import { Postgres } from "../databases/Postgres";
import { setContributionCacheHeaders } from "../service/cloudflareCache";
import { dailyImpactVisibility } from "../service/segment/dailyImpactVisibility";
import { Request, Response } from "express";
import { QueryCacher } from "../utils/queryCacher";
import { contributionStatsKey } from "../service/redis/redisKeys";
import { config } from "../config";
import { db, privateDB } from "../databases/databases";
import { withTransaction } from "../databases/transaction";
import { isMirrorMode } from "../utils/serviceMode";

const DAY = 86400000;
export const contributionDate = (time: number): string => new Date(time + 8 * 3600000).toISOString().slice(0, 10);
const midnight = (date: string): number => Date.parse(`${date}T00:00:00+08:00`);
const CACHE_SECONDS = 300;
const pending = new Map<string, Promise<object>>();
let activeReads = 0;
// Fixed five-minute windows prevent Redis/local/CDN TTLs from adding together,
// and force a new cache key at Beijing midnight. No separate dashboard LRU.
const windowEnd = (now: number): number => (Math.floor(now / (CACHE_SECONDS * 1000)) + 1) * CACHE_SECONDS * 1000;

async function readStats(user: string, year: number, now: number, startedAt: string, calendarOnly = false): Promise<object> {
    // Match getUserInfo: banned users still see their shadow-hidden contributions.
    const excludedShadow = (await isUserBanned(user as HashedUserID)) ? 2 : 1;
    const today = contributionDate(now);
    const start = `${year}-01-01`;
    const end = `${year + 1}-01-01`;
    const impactStart = contributionDate(midnight(today) - 89 * DAY);
    const detailStart = contributionDate(midnight(today) - 6 * DAY);
    const coverageStart = contributionDate(Date.parse(startedAt));
    // A first release reads bounded, indexed per-user ranges.
    return withTransaction(async (connection) => {
        if (connection) await connection.prepare("run", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        if (connection) await connection.prepare("run", "SET LOCAL statement_timeout = '3s'");
        const primary = connection ?? db;
        const privateQuery = connection ?? privateDB;
        const dateExpression = config.postgres?.enabled
            ? `to_char(to_timestamp("timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD')`
            : `date("timeSubmitted" / 1000, 'unixepoch', '+8 hours')`;
        const submissions = await primary.prepare(
            "all",
            `SELECT ${dateExpression} AS "date", COUNT(*) AS "count"
            FROM public."sponsorTimes" WHERE "userID" = ? AND "votes">-2 AND "shadowHidden"!=?
            AND "timeSubmitted" >= ? AND "timeSubmitted" < ?
            GROUP BY 1 ORDER BY 1`,
            [user, excludedShadow, midnight(start), Math.min(midnight(end), now + 1)],
        );
        if (calendarOnly)
            return {
                apiVersion: 1,
                publicUserID: user,
                year,
                today,
                submissions: submissions.map((r: any) => ({ date: r.date, count: Number(r.count) })),
            };
        const visibility = await dailyImpactVisibility(connection, user);
        const impact = await privateQuery.prepare(
            "all",
            `SELECT CAST("stat_date" AS TEXT) AS "date",
            SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
            FROM private."segment_daily_stats" WHERE "contributor_public_id" = ? AND "service" = 'YouTube'
            AND "action_type" = 'skip' AND "stat_date" >= ? AND "stat_date" <= ? AND ${visibility.predicate}
            GROUP BY "stat_date" ORDER BY "stat_date"`,
            [user, impactStart, today, ...visibility.params],
        );
        const categories = await privateQuery.prepare(
            "all",
            `SELECT CAST("stat_date" AS TEXT) AS "date", "category",
            SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
            FROM private."segment_daily_stats" WHERE "contributor_public_id" = ? AND "service" = 'YouTube'
            AND "action_type" = 'skip' AND "stat_date" >= ? AND "stat_date" <= ? AND ${visibility.predicate}
            GROUP BY "stat_date", "category" ORDER BY "stat_date", "category"`,
            [user, detailStart, today, ...visibility.params],
        );
        // Aggregate before ranking: metadata edits must not duplicate a segment.
        // Production ranks inside PostgreSQL; SQLite retains its legacy CI handles.
        const dailyTable = config.postgres?.enabled ? 'private."segment_daily_stats"' : 'privateDB."segment_daily_stats"';
        const ranking = async () => {
            if (!config.postgres?.enabled) {
                // Legacy in-memory CI uses separate SQLite handles; do not change connections.
                const totals = await privateDB.prepare(
                    "all",
                    `SELECT "segment_uuid", SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
                    FROM "segment_daily_stats" WHERE "contributor_public_id" = ? AND "service" = 'YouTube'
                    AND "action_type" = 'skip' AND "stat_date" >= ? AND "stat_date" <= ?
                    GROUP BY "segment_uuid" HAVING SUM("skip_count") > 0`,
                    [user, detailStart > coverageStart ? detailStart : coverageStart, today],
                );
                const metadata = await db.prepare(
                    "all",
                    `SELECT "UUID" AS "uuid", "videoID", "cid", "startTime", "endTime", "category"
                    FROM "sponsorTimes" WHERE "userID" = ? AND "service" = 'YouTube' AND "actionType" = 'skip'
                    AND "hidden" = 0 AND "shadowHidden" = 0 AND "votes" > -2`,
                    [user],
                );
                const visible = new Map(metadata.map((row: any) => [row.uuid, row]));
                return totals
                    .filter((row: any) => visible.has(row.segment_uuid))
                    .map((row: any) => ({
                        ...(visible.get(row.segment_uuid) as object),
                        skips: Number(row.skips),
                        savedMs: Number(row.savedMs),
                    }));
            }
            // Aggregate once, rank both metrics over the whole visible candidate set,
            // and return the union (at most twenty rows), not two independent scans.
            const rows = await primary.prepare(
                "all",
                `WITH totals AS (
                SELECT "segment_uuid", SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
                FROM ${dailyTable} WHERE "contributor_public_id" = ? AND "service" = 'YouTube'
                AND "action_type" = 'skip' AND "stat_date" >= ? AND "stat_date" <= ?
                GROUP BY "segment_uuid" HAVING SUM("skip_count") > 0
            ), ranked AS (
                SELECT s."UUID" AS "uuid", s."videoID" AS "videoID", s."cid", s."startTime" AS "startTime",
                    s."endTime" AS "endTime", s."category", t."skips", t."savedMs",
                    ROW_NUMBER() OVER (ORDER BY t."skips" DESC, t."savedMs" DESC, s."UUID") AS "skipRank",
                    ROW_NUMBER() OVER (ORDER BY t."savedMs" DESC, t."skips" DESC, s."UUID") AS "timeRank"
                FROM totals t JOIN public."sponsorTimes" s ON s."UUID" = t."segment_uuid"
                WHERE s."userID" = ? AND s."service" = 'YouTube' AND s."actionType" = 'skip'
                AND s."hidden" = 0 AND s."shadowHidden" = 0 AND s."votes" > -2
            ) SELECT "uuid", "videoID", "cid", "startTime", "endTime", "category", "skips", "savedMs"
                FROM ranked WHERE "skipRank" <= 10 OR "timeRank" <= 10`,
                [user, detailStart > coverageStart ? detailStart : coverageStart, today, user],
            );
            return rows.map((r: any) => ({
                ...r,
                skips: Number(r.skips),
                savedMs: Number(r.savedMs),
                startTime: Number(r.startTime),
                endTime: Number(r.endTime),
            }));
        };
        const candidates = await ranking();
        // One bounded metadata lookup for both Top 10 lists, no remote API calls.
        if (candidates.length) {
            const info = await primary.prepare(
                "all",
                `SELECT "videoID", "cid", "part", "title" FROM public."videoInfo"
                WHERE ${candidates.map(() => '("videoID" = ? AND "cid" = ?)').join(" OR ")}`,
                candidates.flatMap((segment: any) => [segment.videoID, segment.cid]),
            );
            const byPart = new Map(info.map((r: any) => [`${r.videoID}:${r.cid}`, r]));
            for (const segment of candidates) {
                const detail: any = byPart.get(`${segment.videoID}:${segment.cid}`);
                segment.part = Number.isInteger(Number(detail?.part)) && Number(detail?.part) > 0 ? Number(detail.part) : null;
                segment.title = typeof detail?.title === "string" ? detail.title.slice(0, 300) : null;
            }
        }
        const top = (metric: "skips" | "savedMs", other: "skips" | "savedMs") =>
            [...candidates]
                .sort((a: any, b: any) => b[metric] - a[metric] || b[other] - a[other] || a.uuid.localeCompare(b.uuid))
                .slice(0, 10);
        const topSegments = { bySkips: top("skips", "savedMs"), bySavedMs: top("savedMs", "skips") };
        const cap = Number.isFinite(config.maxRewardTimePerSegmentInSeconds) ? Math.max(0, config.maxRewardTimePerSegmentInSeconds) : 600;
        const reward = `CASE WHEN "endTime" < "startTime" THEN 0 WHEN "endTime"-"startTime">? THEN ? ELSE "endTime"-"startTime" END`;
        const lifetimeRow = await primary.prepare(
            "get",
            `SELECT COUNT(*) AS "submissions",
            COALESCE(SUM(CASE WHEN "actionType"='skip' AND "shadowHidden"!=1 THEN 1 ELSE 0 END),0) AS "skipSegments",
            COALESCE(SUM(CASE WHEN "actionType"='skip' AND "shadowHidden"!=1 AND "views">0 THEN 1 ELSE 0 END),0) AS "usedSegments",
            COALESCE(SUM(CASE WHEN "shadowHidden"!=1 THEN "views" ELSE 0 END),0) AS "skips",
            COALESCE(SUM(CASE WHEN "shadowHidden"!=1 THEN "views"*(${reward})*1000 ELSE 0 END),0) AS "savedMs",
            COALESCE(SUM(CASE WHEN "votes">0 AND "hidden"=0 THEN 1 ELSE 0 END),0) AS "positiveSegments"
            FROM public."sponsorTimes" WHERE "userID"=? AND "votes">-2 AND "shadowHidden"!=?`,
            [cap, cap, user, excludedShadow],
        );
        const lifetime = Object.fromEntries(
            Object.entries(lifetimeRow).map(([key, value]) => [key, key === "savedMs" ? Math.round(Number(value)) : Number(value)]),
        );
        const recent = await primary.prepare(
            "all",
            `SELECT "UUID" AS "uuid", "videoID", "cid", "startTime", "endTime", "category", "actionType", CASE WHEN "shadowHidden"=1 THEN 0 ELSE "views" END AS "views", "votes", "hidden", "timeSubmitted"
            FROM public."sponsorTimes" WHERE "userID"=? AND "service"='YouTube' AND "timeSubmitted"<=?
            ORDER BY "timeSubmitted" DESC, "UUID" ASC LIMIT 10`,
            [user, now],
        );
        const historical = await primary.prepare(
            "all",
            `WITH base AS (
            SELECT "UUID" AS "uuid", "videoID", "cid", "startTime", "endTime", "category", "views" AS "skips", "views"*(${reward})*1000 AS "savedMs"
            FROM public."sponsorTimes" WHERE "userID"=? AND "service"='YouTube' AND "actionType"='skip' AND "views">0
            AND "hidden"=0 AND "shadowHidden"=0 AND "votes">-2 AND "timeSubmitted"<=?
        ), ranked AS (SELECT *, ROW_NUMBER() OVER(ORDER BY "skips" DESC,"savedMs" DESC,"uuid") AS "skipRank",
            ROW_NUMBER() OVER(ORDER BY "savedMs" DESC,"skips" DESC,"uuid") AS "timeRank" FROM base)
            SELECT "uuid","videoID","cid","startTime","endTime","category","skips","savedMs" FROM ranked WHERE "skipRank"<=10 OR "timeRank"<=10`,
            [cap, cap, user, now],
        );
        const extra = [...recent, ...historical];
        const details = extra.length
            ? await primary.prepare(
                  "all",
                  `SELECT "videoID","cid","part","title" FROM public."videoInfo"
            WHERE ${extra.map(() => '("videoID"=? AND "cid"=?)').join(" OR ")}`,
                  extra.flatMap((row: any) => [row.videoID, row.cid]),
              )
            : [];
        const info = new Map(details.map((row: any) => [`${row.videoID}:${row.cid}`, row]));
        const metadata = (row: any) => {
            const detail: any = info.get(`${row.videoID}:${row.cid}`);
            return {
                uuid: row.uuid,
                videoID: row.videoID,
                cid: row.cid,
                startTime: Number(row.startTime),
                endTime: Number(row.endTime),
                category: row.category,
                title: typeof detail?.title === "string" ? detail.title.slice(0, 300) : null,
                part: Number.isInteger(Number(detail?.part)) && Number(detail.part) > 0 ? Number(detail.part) : null,
            };
        };
        const history = historical.map((row: any) => ({
            ...metadata(row),
            skips: Number(row.skips),
            savedMs: Math.round(Number(row.savedMs)),
        }));
        const historicalTopSegments = {
            bySkips: [...history].sort((a, b) => b.skips - a.skips || b.savedMs - a.savedMs || a.uuid.localeCompare(b.uuid)).slice(0, 10),
            bySavedMs: [...history].sort((a, b) => b.savedMs - a.savedMs || b.skips - a.skips || a.uuid.localeCompare(b.uuid)).slice(0, 10),
        };
        const recentSubmissions = recent.map((row: any) => ({
            ...metadata(row),
            timeSubmitted: Number(row.timeSubmitted),
            actionType: row.actionType,
            skips: row.actionType === "skip" ? Math.max(0, Number(row.views)) : null,
            status: row.hidden || Number(row.votes) <= -2 ? "hidden" : "visible",
            positive: Number(row.votes) > 0,
        }));
        const fullCollectionStart = contributionDate(
            midnight(coverageStart) + (Date.parse(startedAt) === midnight(coverageStart) ? 0 : DAY),
        );
        const name = await primary.prepare("get", `SELECT "userName" FROM public."userNames" WHERE "userID" = ?`, [user]);
        const byDate = new Map(impact.map((r: any) => [r.date, r]));
        const days = [];
        for (let t = midnight(impactStart); t <= midnight(today); t += DAY) {
            const date = contributionDate(t);
            const row: any = byDate.get(date);
            const available = date >= coverageStart;
            days.push({
                date,
                skips: available ? Number(row?.skips ?? 0) : null,
                savedMs: available ? Number(row?.savedMs ?? 0) : null,
                status: !available ? "unavailable" : date === coverageStart || date === today ? "partial" : "complete",
            });
        }
        const todaySubmissions =
            year === Number(today.slice(0, 4))
                ? Number(submissions.find((r: any) => r.date === today)?.count ?? 0)
                : Number(
                      (
                          await primary.prepare(
                              "get",
                              `SELECT COUNT(*) AS "count" FROM public."sponsorTimes"
                WHERE "userID" = ? AND "votes">-2 AND "shadowHidden"!=? AND "timeSubmitted" >= ? AND "timeSubmitted" <= ?`,
                              [user, excludedShadow, midnight(today), now],
                          )
                      )?.count ?? 0,
                  );
        return {
            apiVersion: 1,
            todaySubmissions,
            lifetime,
            recentSubmissions,
            historicalTopSegments,
            fullCollectionStart,
            publicUserID: user,
            userName: name?.userName || user,
            year,
            today,
            timezone: "Asia/Shanghai",
            generatedAt: new Date(now).toISOString(),
            collectionStartedAt: startedAt,
            detailStart,
            topSegments,
            submissionBasis: "existing_segments", // Matches popup eligibility; deleted rows cannot be reconstructed.
            submissions: submissions.map((r: any) => ({ date: r.date, count: Number(r.count) })),
            impact: days,
            categories: categories
                .filter((r: any) => r.date >= coverageStart)
                .map((r: any) => ({ date: r.date, category: r.category, skips: Number(r.skips), savedMs: Number(r.savedMs) })),
        };
    });
}

export function contributionStatsAvailable(): boolean {
    const settings = config.contributionStats;
    return !(
        isMirrorMode(config.mode) ||
        config.readOnly ||
        settings?.enabled !== true ||
        typeof settings.collectionStartedAt !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(settings.collectionStartedAt) ||
        !Number.isFinite(Date.parse(settings.collectionStartedAt)) ||
        Date.parse(settings.collectionStartedAt) > Date.now() ||
        new Date(settings.collectionStartedAt.slice(0, 10)).toISOString().slice(0, 10) !== settings.collectionStartedAt.slice(0, 10)
    );
}

export async function getContributionStats(req: Request, res: Response): Promise<Response> {
    setContributionCacheHeaders(res);
    const settings = config.contributionStats;
    if (!contributionStatsAvailable()) return res.status(503).send({ error: "contribution_stats_unavailable" });
    const user = req.query.publicUserID;
    const now = Date.now();
    const currentYear = Number(contributionDate(now).slice(0, 4));
    const year = req.query.year === undefined ? currentYear : Number(req.query.year);
    if (
        (req.query.fields !== undefined && req.query.fields !== "calendar") ||
        typeof user !== "string" ||
        !/^[a-f0-9]{64}$/.test(user) ||
        (req.query.year !== undefined && (typeof req.query.year !== "string" || !/^\d{4}$/.test(req.query.year))) ||
        !Number.isInteger(year) ||
        year < 2020 ||
        year > currentYear
    ) {
        return res.status(400).send({ error: "invalid_contribution_query" });
    }
    const calendarOnly = req.query.fields === "calendar";
    const key =
        contributionStatsKey(user, year, Math.floor(now / (CACHE_SECONDS * 1000)), settings.collectionStartedAt) +
        (calendarOnly ? ".calendar" : "");
    let task = pending.get(key);
    if (task === undefined) {
        if (pending.size >= 256) return res.status(503).set("Retry-After", "5").send({ error: "stats_busy" });
        task = QueryCacher.get(
            async () => {
                // Cache hits do not consume a DB admission slot. This limit is per process.
                if (activeReads >= 4) throw new Error("stats_busy");
                if (db instanceof Postgres) {
                    const pool = db.getStats().pool;
                    if (pool.idle === 0 && pool.total >= (config.postgres.max || 10)) throw new Error("stats_busy");
                }
                activeReads++;
                try {
                    return await readStats(user, year, now, settings.collectionStartedAt, calendarOnly);
                } finally {
                    activeReads--;
                }
            },
            key,
            Math.max(1, Math.floor((windowEnd(now) - now) / 1000)),
        );
        pending.set(key, task);
    }
    try {
        const result = await task;
        const remaining = Math.max(0, Math.floor((windowEnd(now) - Date.now()) / 1000));
        // Do not cache a result that finished after its time window (or midnight).
        setContributionCacheHeaders(res, remaining);
        return res.send(result);
    } catch (error) {
        Logger.warn("Contribution statistics unavailable", {
            reason: error instanceof Error && error.message === "stats_busy" ? "busy" : "query_or_cache_failure",
        });
        return res.status(503).set("Retry-After", "5").send({ error: "stats_temporarily_unavailable" });
    } finally {
        if (pending.get(key) === task) pending.delete(key);
    }
}
