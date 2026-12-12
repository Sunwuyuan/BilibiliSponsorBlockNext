import { Request, Response } from "express";
import { config } from "../config";
import { db } from "../databases/databases";
import { getServiceRole } from "../utils/serviceMode";
import { promiseOrTimeout } from "../utils/promise";
import { MIRROR_HEARTBEAT_KEY } from "../service/mirrorHeartbeat";
import { supportsCidMigrationStorage } from "../databases/atomicBatch";

export async function getCapabilities(_req: Request, res: Response): Promise<Response> {
    const role = getServiceRole(config.mode);
    let heartbeatTimestamp: number | null = null;

    try {
        const row = (await promiseOrTimeout(db.prepare("get", "SELECT value FROM config WHERE key = ?", [MIRROR_HEARTBEAT_KEY]), 1000)) as
            { value?: string } | undefined;
        const parsedTimestamp = Number(row?.value);
        if (Number.isFinite(parsedTimestamp) && parsedTimestamp > 0) heartbeatTimestamp = parsedTimestamp;
    } catch {
        // Capabilities remain available when the optional heartbeat is absent.
    }

    const ageSeconds = heartbeatTimestamp === null ? null : Math.max(0, Math.floor((Date.now() - heartbeatTimestamp) / 1000));

    res.setHeader("Cache-Control", "no-store");
    return res.send({
        apiVersion: 1,
        role,
        readOnly: role !== "primary",
        writePolicy: role === "primary" ? "local" : "upstream-only",
        dataSource: role === "primary" ? "authoritative" : "replica",
        cidReplacement: {
            reporting:
                role === "primary" &&
                !config.readOnly &&
                config.cidReplacement.enabled &&
                config.redis.enabled &&
                supportsCidMigrationStorage(),
            endpoint: "/api/cidReplacement",
            requiresVIP: true,
            singlePartOnly: true,
        },
        heartbeat: {
            updatedAt: heartbeatTimestamp === null ? null : new Date(heartbeatTimestamp).toISOString(),
            ageSeconds,
            stale: ageSeconds === null ? null : ageSeconds > config.mirror.maxStalenessSeconds,
            maxStalenessSeconds: config.mirror.maxStalenessSeconds,
        },
    });
}
