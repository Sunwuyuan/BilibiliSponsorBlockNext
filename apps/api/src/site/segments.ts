import type { Request, Response } from "express";
import { labels } from "./categories";
import { rows, pageBounds } from "./reporting";
import { cached } from "./ranking";

const from = ` FROM "sponsorTimes" s LEFT JOIN "userNames" u USING ("userID") `;
const fields: Record<string, string> = {
    timesubmitted: 's."timeSubmitted"',
    videoid: 's."videoID"',
    starttime: 's."startTime"',
    endtime: 's."endTime"',
    length: '(s."endTime"-s."startTime")',
    votes: "s.votes",
    views: "s.views",
    category: "s.category",
    actiontype: 's."actionType"',
    hidden: "s.hidden",
    shadowhidden: 's."shadowHidden"',
    uuid: 's."UUID"',
    username: 'u."userName"',
    userid: 's."userID"',
};
const select = `SELECT ${Object.entries(fields)
    .map(([name, expr]) => `${expr} AS ${name}`)
    .join(", ")}, s.locked,s.description,s."userAgent" AS useragent,s."videoDuration" AS duration,
    EXISTS (SELECT 1 FROM "vipUsers" v WHERE v."userID"=s."userID") AS vip ${from}`;
function time(seconds: number) {
    const ms = Math.round(Math.abs(seconds) * 1000);
    return (
        (seconds < 0 ? "-" : "") +
        String(Math.floor(ms / 60000)).padStart(2, "0") +
        ":" +
        String(Math.floor(ms / 1000) % 60).padStart(2, "0") +
        "." +
        String(ms % 1000).padStart(3, "0")
    );
}
function timestamp(ms: number) {
    return new Date(ms + 28800000).toISOString().slice(0, 19).replace("T", " ");
}
function record(s: Record<string, any>) {
    return {
        ...s,
        votes: String(s.votes),
        views: String(s.views),
        hidden: String(s.hidden),
        shadowhidden: String(s.shadowhidden),
        locked: String(s.locked),
        timesubmitted: timestamp(+s.timesubmitted),
        category: labels[s.category] || s.category,
        duration: time(s.duration),
        starttime: time(s.starttime),
        endtime: time(s.endtime),
        length: time(s.length),
    };
}
const distinctVideo = [
    "timesubmitted",
    "starttime",
    "endtime",
    "length",
    "votes",
    "views",
    "category",
    "shadowhidden",
    "uuid",
    "username",
    "actiontype",
    "hidden",
    "userid",
];
export async function segmentPage(req: Request, res: Response) {
    const kind = req.path.split("/")[3] === "browser" ? "index" : req.path.split("/")[3];
    const query = new URL(req.originalUrl, "http://site").searchParams;
    let video = kind === "video" ? req.params.id : null;
    const target = kind === "uuid" ? (await rows(`${select} WHERE s."UUID"=$1`, [req.params.id]))[0] : null;
    if (kind === "uuid" && !target) return res.status(404).json({ kind: "missing" });
    if (target) video = target.videoid;
    const user = kind === "userid" ? req.params.id : target?.userid;
    const filters =
        kind === "index"
            ? []
            : [
                  ...(video ? [] : ["videoid"]),
                  "votes",
                  "views",
                  "category",
                  "shadowhidden",
                  "uuid",
                  ...(video ? ["username", "user"] : []),
                  "actiontype",
              ];
    const columns =
        kind === "index"
            ? Object.keys(fields)
            : video
              ? distinctVideo
              : [
                    "timesubmitted",
                    "videoid",
                    "starttime",
                    "endtime",
                    "length",
                    "votes",
                    "views",
                    "category",
                    "shadowhidden",
                    "uuid",
                    "actiontype",
                    "hidden",
                ];
    const data: Record<string, any> = {
        kind,
        categories: labels,
        filters,
        columns,
        target: target ? record(target) : null,
        locks: [],
        warnings: [],
    };
    if (kind === "index") {
        const input = query.get("videoid");
        if (input) {
            const match = input
                .trim()
                .match(/^(?:https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/)?(BV[0-9A-Za-z]{10}|av\d+)\/?(?:[?#].*)?$/);
            return match ? res.redirect("/api/site/video/" + match[1] + "/") : res.status(404).json({ kind: "missing" });
        }
        for (const key of ["userid", "uuid"])
            if (query.get(key)) return res.redirect(`/api/site/${key}/${encodeURIComponent(query.get(key))}/`);
        if (query.get("username")) {
            const name = query.get("username"),
                args = [name];
            const [count] = await rows('SELECT count(*) FROM "userNames" WHERE "userName"=$1', args);
            const { number, pages, offset } = pageBounds(query.get("matches"), +count.count, 50);
            const ids = await rows('SELECT "userID" FROM "userNames" WHERE "userName"=$1 ORDER BY "userID" LIMIT 50 OFFSET $2', [
                name,
                offset,
            ]);
            data.account_search = { name, ids: ids.map((r) => r.userID), number, pages };
        }
    }
    const args: unknown[] = [],
        where: string[] = [];
    const condition = (expr: string, value: unknown) => {
        args.push(value);
        where.push(expr.replace("?", `$${args.length}`));
    };
    if (video) {
        data.videoid = video;
        condition('s."videoID"=?', video);
        const [counts] = await rows(
            `SELECT count(*)::int AS submissions,count(*) FILTER(WHERE votes<=-2)::int AS ignored, count(*) FILTER(WHERE votes>=-1 AND (hidden=1 OR "shadowHidden">=1))::int AS hidden FROM "sponsorTimes" WHERE "videoID"=$1`,
            [video],
        );
        Object.assign(data, counts);
        const locks = await rows('SELECT "actionType",category,reason FROM "lockCategories" WHERE "videoID"=$1', [video]);
        data.locks = ["skip", "full", "mute"].flatMap((action) =>
            locks.filter((r) => r.actionType === action).map((r) => [action, labels[r.category] || r.category, r.reason]),
        );
        if (!target) {
            const bindings = ` FROM "portVideo" WHERE "bvID"=$1 AND hidden=0 AND votes>-2`;
            const [c] = await rows(`SELECT count(*)${bindings}`, [video]);
            const p = pageBounds(query.get("bindings"), +c.count);
            data.youtube_bindings = await rows(
                `SELECT "UUID" AS uuid,"ytbID" AS youtube,cid,votes::text AS votes${bindings} ORDER BY cid,"UUID" LIMIT 25 OFFSET $2`,
                [video, p.offset],
            );
            data.binding_page = p.number;
            data.binding_pages = p.pages;
        } else data.start = Math.max(0, Math.floor(target.starttime) - 2);
    }
    if (user) {
        if (!target) {
            data.userid = user;
            condition('s."userID"=?', user);
        }
        const [r] = await rows(
            `SELECT count(*)::int AS user_submissions,count(*) FILTER(WHERE votes<=-2)::int AS user_ignored,
            count(*) FILTER(WHERE votes>=-1 AND (hidden=1 OR "shadowHidden">=1))::int AS user_hidden,sum(views)::float AS views,
            coalesce(sum(views) FILTER(WHERE votes<=-2),0)::float AS ignored_views FROM "sponsorTimes" WHERE "userID"=$1`,
            [user],
        );
        if (!r.user_submissions && !/^(?:[a-f0-9]{64}|PORT)$/.test(user)) return res.status(404).json({ kind: "missing" });
        Object.assign(data, r);
        data.percent_ignored = r.user_submissions ? Math.round((r.user_ignored * 1000) / r.user_submissions) / 10 : 0;
        data.percent_ignored_views = r.views ? Math.round((r.ignored_views * 1000) / r.views) / 10 : 0;
        data.username = (await rows('SELECT "userName" FROM "userNames" WHERE "userID"=$1', [user]))[0]?.userName || null;
        data.vip = Boolean((await rows('SELECT 1 FROM "vipUsers" WHERE "userID"=$1', [user])).length);
        if (!target)
            data.warnings = (await rows('SELECT reason FROM warnings WHERE "userID"=$1 AND enabled=1', [user])).map((r) => r.reason);
    }
    for (const f of filters) {
        if (f === "votes" || f === "views") {
            for (const [suffix, op] of [
                ["_min", ">="],
                ["_max", "<="],
            ]) {
                const v = query.get(f + suffix);
                if (v && Number.isFinite(Number(v))) condition(fields[f] + op + "?", Number(v));
            }
        } else if (query.get(f)) {
            if (f === "category" || f === "actiontype") condition(fields[f] + "=ANY(?::text[])", query.getAll(f));
            else if (f === "shadowhidden") where.push(query.get(f) === "1" ? 's."shadowHidden">=1' : 's."shadowHidden"=0');
            else if (f === "username") condition('strpos(lower(u."userName"),lower(?))>0', query.get(f));
            else condition(fields[f === "user" ? "userid" : f] + "=?", query.get(f));
        }
    }
    const clause = where.length ? " WHERE " + where.join(" AND ") : "";
    const countRows = () => rows(`SELECT count(*)${from}${clause}`, args);
    const [count] = kind === "index" ? await cached("index-count", countRows, 30000) : await countRows();
    const p = pageBounds(query.get("page"), +count.count);
    const sort = query.get("sort") || "-timesubmitted",
        key = sort.replace(/^-/, "");
    const order = columns.includes(key)
        ? fields[key] + (sort.startsWith("-") ? " DESC" : " ASC") + " NULLS LAST"
        : fields.timesubmitted + " DESC";
    data.records = (
        await rows(`${select}${clause} ORDER BY ${order},s."UUID" LIMIT 25 OFFSET $${args.length + 1}`, [...args, p.offset])
    ).map(record);
    const updated = await cached("updated", async () => (await rows("SELECT value FROM config WHERE key='updated'"))[0]?.value, 30000);
    data.updated = Number.isFinite(Date.parse(updated)) ? timestamp(Date.parse(updated)) : "更新时间未知";
    return res.json({ ...data, number: p.number, pages: p.pages });
}
