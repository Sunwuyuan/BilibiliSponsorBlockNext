import { labels, rankFields } from "./categories";
import { rows } from "./reporting";

export const sortFields = ["minutesSaved", "viewCount", "totalSubmissions", "userVotes", "portVideoSubmissions"];
const hour = 3600000;
const cache = new Map<string, { value?: any; end: number; pending?: Promise<any> }>();
export async function cached<T>(key: string, load: () => Promise<T>, ttl = hour): Promise<T> {
    const entry = cache.get(key) || { end: 0 };
    cache.set(key, entry);
    if (entry.value !== undefined && entry.end > Date.now()) return entry.value;
    if (!entry.pending)
        entry.pending = load()
            .then((value) => {
                entry.value = value;
                entry.end = Date.now() + ttl;
                return value;
            })
            .catch((error) => {
                if (entry.value === undefined) throw error;
                entry.end = Date.now() + 60000;
                return entry.value;
            })
            .finally(() => {
                delete entry.pending;
            });
    return entry.pending;
}
export function ranking(sort: string, category?: string) {
    if (!sortFields.includes(sort) || (category && !Object.prototype.hasOwnProperty.call(labels, category))) throw Error("Invalid ranking");
    return cached(`ranking/${sort}/${category || ""}`, async () => {
        if (!category) return rows(`SELECT * FROM "topUser" ORDER BY "${sort}" DESC, "userName" LIMIT 100`);
        return rows(
            `WITH counts AS (
            SELECT coalesce(u."userName", s."userID") AS "userName", count(*) AS "totalSubmissions",
                sum(s.views) AS "viewCount", sum(least(s."endTime" - s."startTime", $2) / 60 * s.views) AS "minutesSaved",
                sum(s.votes) AS "userVotes" FROM "sponsorTimes" s LEFT JOIN "userNames" u USING ("userID")
            WHERE s.category=$1 AND s.votes>=0 AND s."shadowHidden"!=1 AND NOT EXISTS
                (SELECT 1 FROM "shadowBannedUsers" b WHERE b."userID"=s."userID") GROUP BY 1
        ), ports AS (
            SELECT coalesce(u."userName", p."userID") AS "userName", count(*) AS "portVideoSubmissions"
            FROM "portVideo" p LEFT JOIN "userNames" u USING ("userID") WHERE p.votes>=0 AND p.hidden=0
            AND NOT EXISTS (SELECT 1 FROM "shadowBannedUsers" b WHERE b."userID"=p."userID") GROUP BY 1
        ) SELECT counts.*, coalesce(ports."portVideoSubmissions",0) AS "portVideoSubmissions" FROM counts
        LEFT JOIN ports USING ("userName") ORDER BY "${sort}" DESC, "userName" LIMIT 100`,
            [category, Number(process.env.STATS_MAX_REWARD_TIME_PER_SEGMENT_SECONDS || 86400)],
        );
    });
}
export function rankArrays(list: Awaited<ReturnType<typeof ranking>>, categories: boolean) {
    const data: Record<string, unknown[]> = {};
    for (const [key, field] of Object.entries({
        userNames: "userName",
        viewCounts: "viewCount",
        totalSubmissions: "totalSubmissions",
        minutesSaved: "minutesSaved",
        votes: "userVotes",
        portVideo: "portVideoSubmissions",
    })) {
        data[key] = list.map((row) => (key === "userNames" ? row[field] : Number(row[field])));
    }
    if (categories) {
        data.categoryStats = list.map((row) => Object.values(rankFields).map((field) => Number(row[field])));
        data.categoryIds = Object.keys(rankFields);
    }
    return data;
}
const counts = { chrome: 0, firefox: 0, edge: 0, counter: 0 };
export function audience() {
    return cached(
        "audience",
        async () => {
            const load = async (url: string) => {
                const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
                if (!res.ok) throw Error("counter unavailable");
                return res;
            };
            const sources = {
                chrome: async () => {
                    const svg = await (await load("https://img.shields.io/chrome-web-store/users/kafcjihdjkahachlchkgnmpiompjnoid")).text();
                    const m = svg.match(/<title>users: ([\d,.]+)([km]?)<\/title>/i);
                    return m ? Number(m[1].replace(/,/g, "")) * ({ k: 1000, m: 1000000 }[m[2].toLowerCase()] || 1) : NaN;
                },
                firefox: async () =>
                    (await (await load("https://addons.mozilla.org/api/v5/addons/addon/bilisponsorblock/")).json()).average_daily_users,
                edge: async () =>
                    (
                        await (
                            await load(
                                "https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/khkeolgobhdoloioehjgfpobjnmagfha",
                            )
                        ).json()
                    ).activeInstallCount,
                counter: async () =>
                    process.env.STATS_USER_COUNTER_URL
                        ? (await (await load(`${process.env.STATS_USER_COUNTER_URL}/api/v1/userCount`)).json()).userCount
                        : 0,
            };
            await Promise.allSettled(
                (Object.keys(sources) as (keyof typeof sources)[]).map(async (key) => {
                    const n = await sources[key]();
                    if (Number.isFinite(n)) counts[key] = n;
                }),
            );
            const activeUsers = counts.chrome + counts.firefox + counts.edge;
            return { activeUsers, apiUsers: Math.max(counts.counter, activeUsers) };
        },
        hour * 14,
    );
}
