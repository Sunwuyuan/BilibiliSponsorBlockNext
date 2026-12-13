import { CronJob } from "cron";

import { config as serverConfig } from "../config";
import { Logger } from "../utils/logger";
import { db } from "../databases/databases";
import { Sqlite } from "../databases/Sqlite";

const jobConfig = serverConfig?.crons?.downvoteSegmentArchive;

export const archiveDownvoteSegment = async (dayLimit: number, voteLimit: number, runTime?: number): Promise<number> => {
    const timeNow = runTime || new Date().getTime();
    const threshold = dayLimit * 86400000;

    Logger.info(`DownvoteSegmentArchiveJob starts at ${timeNow}`);
    try {
        const columns = `"videoID", "startTime", "endTime", "votes", "locked", "incorrectVotes", "UUID", "userID", "timeSubmitted", "views",
            "category", "service", "actionType", "videoDuration", "hidden", "reputation", "shadowHidden", "hashedVideoID",
            "userAgent", "description", "cid", "ytbID", "ytbSegmentUUID", "portUUID"`;
        const source = `FROM "sponsorTimes" WHERE "votes" < ? AND "timeSubmitted" < ?`;
        const insert = `INSERT INTO "archivedSponsorTimes" (${columns}) SELECT ${columns}`;
        const params = [voteLimit, timeNow - threshold];
        if (db instanceof Sqlite) {
            db.runWriteBatch([
                { query: `${insert} ${source}`, params },
                { query: `DELETE ${source}`, params },
            ]);
        } else {
            await db.prepare("run", `WITH moved AS (DELETE ${source} RETURNING ${columns}) ${insert} FROM moved`, params);
        }
    } catch (err) {
        Logger.error("Failed to archive downvoted segments");
        Logger.error(err as string);
        return 1;
    }

    Logger.info("DownvoteSegmentArchiveJob finished");
    return 0;
};

const DownvoteSegmentArchiveJob = new CronJob(
    jobConfig?.schedule || "0 0 * * * 0",
    () => void archiveDownvoteSegment(jobConfig?.timeThresholdInDays, jobConfig?.voteThreshold),
);

if (serverConfig?.crons?.enabled && jobConfig && !jobConfig.schedule) {
    Logger.error("Invalid cron schedule for downvoteSegmentArchive");
}

export default DownvoteSegmentArchiveJob;
