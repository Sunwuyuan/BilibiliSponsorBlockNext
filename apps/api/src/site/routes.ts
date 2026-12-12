import type { Request, Response, Router } from "express";
import { reportingEnabled, rows, pageBounds } from "./reporting";
import { audience, cached, ranking, rankArrays, sortFields } from "./ranking";
import { segmentPage } from "./segments";
import { snapshot } from "./statistics";
import { labels } from "./categories";

function pagination(req: Request, total: number) {
    const page = String(req.query.page ?? 1),
        size = String(req.query.pageSize ?? 25);
    if (!/^[1-9]\d{0,8}$/.test(page) || !/^[1-9]\d{0,2}$/.test(size) || +size > 100) return null;
    return { page: +page, pageSize: +size, pages: Math.ceil(total / +size), total };
}
export function installSiteRoutes(router: Router) {
    if (!reportingEnabled) return;
    router.get(["/api/site/browser/", "/api/site/video/:id/", "/api/site/uuid/:id/", "/api/site/userid/:id/"], segmentPage);
    router.get("/api/site/username/*", (req, res) =>
        res.redirect(
            "/api/site/browser/?" + new URLSearchParams({ username: (req.params as Record<string, string>)[0].replace(/\/$/, "") }),
        ),
    );
    router.get(["/api/site/", "/api/site/stats/"], async (req, res) => {
        const home = req.path.replace(/\/$/, "") === "/api/site";
        if (home && ["videoid", "uuid", "username", "userid"].some((k) => req.query[k]))
            return res.redirect("/api/site/browser/" + new URL(req.originalUrl, "http://site").search);
        if (!home && req.query.accounts === "1") {
            const accounts = await cached("site-account-ranking", async () =>
                rows(`
                WITH contributions AS (
                    SELECT s."userID", count(*) AS submissions, sum(s.views) AS views,
                        sum((s."endTime"-s."startTime")/60*s.views) AS minutes
                    FROM "sponsorTimes" s WHERE s.votes > -2 AND s."shadowHidden" <> 1 GROUP BY s."userID"
                    UNION ALL SELECT DISTINCT "userID",0,0,0 FROM "portVideo" WHERE votes > -2 AND hidden=0
                ) SELECT c."userID",u."userName",sum(submissions) AS submissions,sum(views) AS views,sum(minutes) AS minutes
                FROM contributions c LEFT JOIN "userNames" u USING ("userID")
                WHERE NOT EXISTS (SELECT 1 FROM "shadowBannedUsers" b WHERE b."userID"=c."userID")
                GROUP BY c."userID",u."userName" ORDER BY submissions DESC,c."userID"`),
            );
            const p = pageBounds(req.query.page, accounts.length, 500);
            return res.json({
                kind: "ranking",
                number: p.number,
                pages: p.pages,
                leaders: accounts
                    .slice(p.offset, p.offset + 500)
                    .map((r) => [r.userName || r.userID, +r.submissions, +r.minutes, +r.views, r.userID]),
            });
        }
        const ranked = await ranking("totalSubmissions");
        const leaders = ranked.map((r) => [r.userName, +r.totalSubmissions, +r.minutesSaved, +r.viewCount]);
        if (home) return res.json({ kind: "home", summary: (await snapshot())?.summary || {}, leaders: leaders.slice(0, 5) });
        const p = pageBounds(req.query.page, leaders.length);
        return res.json({
            kind: "ranking",
            leaders: leaders.slice(p.offset, p.offset + 25),
            number: p.number,
            pages: p.pages,
            start: leaders.length ? p.offset + 1 : 0,
        });
    });
    router.get("/api/site/stats/overview/", async (req, res) => {
        const doc = await snapshot(),
            days = [...(doc?.activity || [])].reverse();
        const p = pageBounds(req.query.page, days.length, 30);
        return res.json({
            kind: "overview",
            summary: doc?.summary || {},
            days: days.slice(p.offset, p.offset + 30),
            number: p.number,
            pages: p.pages,
        });
    });
    for (const [route, kind] of Object.entries({
        install: "install",
        donate: "support",
        admin: "federationAdmin",
        "federation/admin": "federationAdmin",
        federation: "federation",
    })) {
        router.get(`/api/site/${route}/`, (_req, res) => res.json({ kind }));
    }
    router.get("/api/site/pubkey/:key([a-f0-9]{64})/", (req, res) => res.json({ kind: "pubkey", publicKey: req.params.key }));
    router.get("/api/site/*", (_req, res) => res.status(404).json({ kind: "missing" }));
    router.get(["/api/getDaysSavedFormatted", "/stats/api/days-saved"], async (_req, res) => {
        const result = await cached("daysSaved", async () => {
            const [row] = await rows('SELECT sum(("endTime"-"startTime")/86400*views) AS days FROM "sponsorTimes" WHERE "shadowHidden"!=1');
            return { daysSaved: row.days === null ? "0" : Number(row.days).toFixed(2) };
        });
        return res.json(result);
    });
    router.get(["/api/getTotalStats", "/stats/api/total"], async (req, res) => {
        const total = await cached("total", async () => {
            const [row] = await rows(`SELECT count(*)::int AS "totalSubmissions",coalesce(sum(views),0)::float AS "viewCount",
                coalesce(sum(("endTime"-"startTime")/60*views),0) AS minutes FROM "sponsorTimes" WHERE "shadowHidden"!=1 AND votes>=0`);
            return { totalSubmissions: row.totalSubmissions, viewCount: row.viewCount, minutesSaved: Math.round(row.minutes) };
        });
        const userCount =
            req.query.countContributingUsers === "true"
                ? await cached("users", async () => +(await rows('SELECT count(DISTINCT "userID") FROM "sponsorTimes"'))[0].count)
                : 0;
        return res.json({ ...total, userCount, ...(await audience()) });
    });
    const leaderboard = async (req: Request, res: Response) => {
        const sort = sortFields[parseInt(String(req.query.sortType), 10)];
        const byCategory = /category/i.test(req.path),
            category = byCategory ? String(req.query.category || "") : undefined;
        if (!sort || (byCategory && !Object.prototype.hasOwnProperty.call(labels, category))) return res.status(400).send("Bad Request");
        const list = await ranking(sort, category),
            categoryStats = !byCategory && req.query.categoryStats === "true";
        if (req.query.page === undefined && req.query.pageSize === undefined) return res.json(rankArrays(list, categoryStats));
        const p = pagination(req, list.length);
        if (!p) return res.status(400).send("Bad Request");
        return res.json({ ...rankArrays(list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize), categoryStats), pagination: p });
    };
    router.get(["/api/getTopUsers", "/api/getTopCategoryUsers", "/stats/api/top-users", "/stats/api/top-category-users"], leaderboard);
    router.get("/stats/api/overview", async (req, res) => {
        const doc = await snapshot();
        if (!doc) return res.status(503).json({ detail: "Statistics have not been generated yet" });
        let tag = `stats-${doc.sourceUpdatedAt || doc.generatedAt}`,
            body = doc;
        if (["collection", "page", "pageSize"].some((k) => req.query[k] !== undefined)) {
            const field = String(req.query.collection || "activity");
            if (!["activity", "skipSnapshots", "categoryDistribution", "contributorDistribution", "hourlyContribution"].includes(field))
                return res.status(400).send("Bad Request");
            const list = (field === "hourlyContribution" ? doc[field]?.points : doc[field]) || [],
                p = pagination(req, list.length);
            if (!p) return res.status(400).send("Bad Request");
            tag += `-${field}-${p.page}-${p.pageSize}`;
            body = { collection: field, items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize), pagination: p };
        }
        res.set({ ETag: `"${tag}"`, "Cache-Control": "public, max-age=300, stale-while-revalidate=60" });
        return req.fresh ? res.status(304).end() : res.json(body);
    });
}
