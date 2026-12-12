import { promises as fs } from "fs";
import path from "path";
import { CronJob } from "cron";
import { Logger } from "../utils/logger";
import { readArchive, storeArchive } from "./archive";
import { rows } from "./reporting";
import * as sql from "./statisticsQueries";

const file = process.env.STATS_DATA_FILE;
let current: Record<string, any>;
let refresh: Promise<void>;
export async function snapshot() {
    if (!current && file) {
        try {
            current = JSON.parse(await fs.readFile(file, "utf8"));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            current = await readArchive();
        }
    }
    return current;
}
const definitions = {
    dau: "当天至少提交一个片段的唯一用户数，不含系统用户 PORT",
    dau24h: "截至镜像刷新时间最近 24 小时至少提交一个片段的唯一用户数，不含系统用户 PORT",
    mau30: "截至当天最近 30 天至少提交一个片段的唯一用户数，不含系统用户 PORT",
    submissions: "真实用户提交的片段数，不含系统用户 PORT",
    skipCount: "计算时有效片段的累计跳过次数",
    coveredVideos: "至少有一个当前有效社区片段的唯一视频数",
    hourlyContribution: "最近 90 天按北京时间计算的日均小时贡献人数和提交量",
    minutesSaved: "按当前有效片段时长和累计跳过次数估算的节省分钟数",
};
const dayMs = 86400000;
const dateAt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
async function update() {
    const previous = await snapshot();
    const generatedAt = new Date().toISOString();
    // The primary database receives live writes. Its imported dump timestamp can be days old.
    const end = Math.floor(Date.parse(generatedAt) / 3600000) * 3600000;
    const source = new Date(end).toISOString();
    const local = end + 8 * 3600000;
    const date = dateAt(local);
    const activity = await rows(sql.activity, [date]);
    const coverage = new Map((await rows(sql.coverage)).map((r) => [r.coverage_day, +r.count]));
    let cumulative = 0;
    for (const day of activity) {
        day.dailyCoveredVideos = coverage.get(day.date) || 0;
        cumulative += day.dailyCoveredVideos;
        day.cumulativeCoveredVideos = cumulative;
    }
    const [t] = await rows(sql.totals);
    const [rolling] = await rows(sql.rolling, [end - dayMs, end]);
    const last = activity.at(-1);
    const summary = {
        dau: last?.dau || 0,
        dau24h: +rolling.count,
        mau30: last?.mau30 || 0,
        communitySubmissions: last?.cumulativeSubmissions || 0,
        totalSubmissions: +t.total_submissions,
        coveredVideos: +t.covered_videos,
        contributorCount: +t.contributor_count,
        skipCount: +t.skip_count,
        minutesSaved: Math.round(+t.minutes_saved),
    };
    const hours = await rows(sql.hours, [dateAt(local - 89 * dayMs), date]);
    const average = (value: number) => Math.round((value || 0) / 9) / 10;
    const hourlyContribution = {
        periodDays: 90,
        points: Array.from({ length: 24 }, (_, hour) => {
            const r = hours.find((v) => +v.submission_hour === hour);
            return { hour, averageContributors: average(+r?.contributors), averageSubmissions: average(+r?.submissions) };
        }),
    };
    const ranges = ["1", "2–5", "6–20", "21–100", "101–500", "501+"];
    const contributorDistribution = (await rows(sql.contributors)).map((r) => ({
        range: ranges[+r.bucket - 1],
        contributors: +r.contributors,
        submissions: +r.submissions,
    }));
    const categoryDistribution = (await rows(sql.categories)).map((r) => ({
        category: r.category,
        submissions: +r.submissions,
        skipCount: +r.skip_count,
        minutesSaved: Math.round(r.minutes_saved),
    }));
    const skipSnapshots = (previous?.skipSnapshots || []).filter((r: { sourceUpdatedAt: string }) => r.sourceUpdatedAt !== source);
    skipSnapshots.push({
        capturedAt: generatedAt,
        sourceUpdatedAt: source,
        skipCount: summary.skipCount,
        totalSubmissions: summary.totalSubmissions,
        minutesSaved: summary.minutesSaved,
    });
    const result = {
        ...previous,
        definitions,
        schemaVersion: 2,
        projectStartedAt: "2024-01-01",
        timeZone: "Asia/Shanghai",
        sourceUpdatedAt: source,
        generatedAt,
        activity,
        summary,
        skipSnapshots,
        hourlyContribution,
        categoryDistribution,
        contributorDistribution,
    };
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(result));
    await storeArchive(result);
    await fs.rename(tmp, file);
    current = result;
    Logger.info("Public site statistics refreshed");
}
export function startSiteStatistics() {
    function run() {
        if (!refresh)
            refresh = update()
                .catch((error) => Logger.error(`Site statistics refresh: ${error.message}`))
                .finally(() => {
                    refresh = null;
                });
    }
    run();
    new CronJob("0 0 * * * *", run).start();
}
