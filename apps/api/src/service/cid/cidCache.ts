import { randomUUID } from "crypto";
import { config } from "../../config";
import redis from "../redis/redis";
import { CID_ALGORITHM, CID_FINGERPRINT_VERSION, CidReplacement, PreviewFingerprint } from "../../types/cidReplacement.model";
import { Logger } from "../../utils/logger";
import { getCidDiskCache } from "./cidDiskCache";

export const CID_WORKER_KEY = "cidMigration.worker.v1";
export const previewKey = (videoID: string, cid: string) => `cidMigration.preview.${CID_FINGERPRINT_VERSION}.${videoID}.${cid}`;
export const resultKey = (videoID: string, oldCid: string, newCid: string) =>
    `cidMigration.result.${CID_ALGORITHM}.${videoID}.${oldCid}.${newCid}`;

export function getPreviewFingerprint(videoID: string, cid: string): Promise<PreviewFingerprint | null> {
    return getCidDiskCache().get(previewKey(videoID, cid));
}

export async function savePreviewFingerprint(videoID: string, cid: string, fingerprint: PreviewFingerprint): Promise<void> {
    await getCidDiskCache().set(previewKey(videoID, cid), fingerprint, 7 * 86400);
}

export function getCachedResult(videoID: string, oldCid: string, newCid: string): Promise<CidReplacement | null> {
    return getCidDiskCache().get(resultKey(videoID, oldCid, newCid));
}

export async function cacheResult(result: CidReplacement): Promise<void> {
    if (result.status === "migrated") return;
    await getCidDiskCache().set(
        resultKey(result.videoID, result.oldCid, result.newCid),
        result,
        result.status === "rejected" ? 86400 : 600,
    );
}

/** Unlike the general-purpose lock, this lease never permits work when Redis is unavailable. */
export async function acquireCidWorker(): Promise<{ valid: () => Promise<boolean>; release: () => Promise<void> } | null> {
    if (!config.redis?.enabled) throw new Error("redis_required");
    const token = randomUUID();
    const reply = await redis.sendCommand(["SET", CID_WORKER_KEY, token, "NX", "PX", "90000"]);
    if (reply !== "OK") return null;
    return {
        valid: async () => (await redis.sendCommand(["GET", CID_WORKER_KEY])) === token,
        release: async () => {
            await redis
                .sendCommand([
                    "EVAL",
                    'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end',
                    "1",
                    CID_WORKER_KEY,
                    token,
                ])
                .catch((e) => Logger.warn(`CID lease release failed: ${e}`));
        },
    };
}
