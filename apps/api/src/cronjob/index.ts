import { reportingEnabled } from "../site/reporting";
import { startSiteStatistics } from "../site/statistics";
import { config } from "../config";
import { Logger } from "../utils/logger";
import { dumpDatabaseJob } from "./dumpDatabase";
import { refreshCidJob } from "./refreshCid";
import { mirrorHeartbeatJob, updateMirrorHeartbeat } from "../service/mirrorHeartbeat";
import { getServiceRole } from "../utils/serviceMode";
import { startMirrorStatusReporter } from "../service/mirrorStatus";

export function startAllCrons(): void {
    startMirrorStatusReporter();
    if (reportingEnabled && config.mode === "production") startSiteStatistics();

    if (getServiceRole(config.mode) === "primary" && config.mode === "production" && !config.readOnly) {
        void updateMirrorHeartbeat().catch((error) => Logger.error(`Initial mirror heartbeat failed: ${error}`));
        mirrorHeartbeatJob.start();
    }

    if (config?.crons?.enabled) {
        Logger.info("Crons started");

        if (config.mode === "production") {
            // only run in production mode
            dumpDatabaseJob.start();
            refreshCidJob.start();
        }
    } else {
        Logger.info("Crons dissabled");
    }
}
