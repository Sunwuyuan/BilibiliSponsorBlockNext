import { CronJob } from "cron";
import { db } from "../databases/databases";
import { Logger } from "../utils/logger";

export const MIRROR_HEARTBEAT_KEY = "mirrorHeartbeat";

export async function updateMirrorHeartbeat(): Promise<void> {
    await db.prepare(
        "run",
        `INSERT INTO config (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [MIRROR_HEARTBEAT_KEY, String(Date.now())],
    );
}

export const mirrorHeartbeatJob = new CronJob("* * * * *", () => {
    void updateMirrorHeartbeat().catch((error) => Logger.error(`Mirror heartbeat failed: ${error}`));
});
