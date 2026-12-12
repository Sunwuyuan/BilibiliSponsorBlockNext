import { createHash, randomUUID } from "crypto";
import { config } from "../../config";
import { db } from "../../databases/databases";
import { supportsCidMigrationStorage } from "../../databases/atomicBatch";
import { commitCidMigration, getLatestMigration, getMigrationCandidates, getMigrationOrigins } from "../../dao/cidMigration";
import { saveVideoInfo } from "../../dao/videoInfo";
import { CID_ALGORITHM, CidReplacement, PreviewFingerprint } from "../../types/cidReplacement.model";
import { Service, VideoID } from "../../types/segments.model";
import { invalidateSegmentCaches } from "../segment/segmentCache";
import { BilibiliPreviewClient, PreviewUnavailable } from "./bilibiliPreview";
import { verifyCidSegments } from "./segmentVerification";
import { acquireCidWorker, cacheResult, getCachedResult, getPreviewFingerprint, savePreviewFingerprint } from "./cidCache";
import redis from "../redis/redis";
import { cidListKey, shadowHiddenIPKey, videoDetailCacheKey } from "../redis/redisKeys";
import { Logger } from "../../utils/logger";

export class CidReportError extends Error {
    constructor(
        readonly statusCode: number,
        readonly reason: string,
    ) {
        super(reason);
    }
}

export async function invalidateMigrationCaches(result: CidReplacement): Promise<void> {
    await invalidateSegmentCaches({ videoID: result.videoID });
    const keys = new Set([cidListKey(result.videoID), videoDetailCacheKey(result.videoID)]);
    for (const s of result.migratedSegments ?? []) {
        for (const cid of [result.oldCid, result.newCid])
            keys.add(shadowHiddenIPKey(result.videoID, cid, s.timeSubmitted, Service.YouTube));
    }
    await Promise.all([...keys].map((key) => redis.del(key).catch((e) => Logger.warn(`CID cache invalidation failed: ${e}`))));
}

export async function getCidReport(videoID: VideoID, oldCid: string, newCid: string): Promise<CidReplacement | null> {
    return (await getLatestMigration(videoID, oldCid, newCid)) ?? (await getCachedResult(videoID, oldCid, newCid));
}

export async function reportCidReplacement(videoID: VideoID, oldCid: string, newCid: string): Promise<CidReplacement> {
    if (config.readOnly) throw new CidReportError(405, "read_only");
    if (!config.cidReplacement.enabled) throw new CidReportError(503, "cid_replacement_disabled");
    if (!supportsCidMigrationStorage()) throw new CidReportError(503, "persistent_storage_required");

    const snapshot = await getMigrationCandidates(videoID, oldCid, newCid);
    const candidateSnapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const source = snapshot.filter((s) => s.cid === oldCid && !s.ported);
    const previous = await getLatestMigration(videoID, oldCid, newCid);
    if (previous && !source.length) {
        // Also repair caches if a process died after COMMIT but before invalidation.
        await invalidateMigrationCaches(previous);
        return previous;
    }
    const cached = await getCachedResult(videoID, oldCid, newCid);
    if (cached?.retryAfter > Date.now() && cached.candidateSnapshotHash === candidateSnapshotHash) return cached;
    const history: { cid: string; part: number; channelID: string; title: string; published: number }[] = await db.prepare(
        "all",
        `SELECT "cid", "part", "channelID", "title", "published" FROM "videoInfo" WHERE "videoID" = ?`,
        [videoID],
    );
    const oldInfo = history.find((p) => String(p.cid) === oldCid && p.part === 1);
    if (!oldInfo) throw new CidReportError(422, "unknown_old_cid");
    if (history.some((p) => p.part !== 1)) throw new CidReportError(422, "historical_multipart_video");
    if (!source.length) throw new CidReportError(422, "no_source_segments");
    if (snapshot.length > 500) throw new CidReportError(422, "too_many_segments");

    let worker: Awaited<ReturnType<typeof acquireCidWorker>>;
    try {
        worker = await acquireCidWorker();
    } catch {
        throw new CidReportError(503, "redis_unavailable");
    }
    if (!worker) throw new CidReportError(429, "verification_busy");
    const client = new BilibiliPreviewClient();
    const result: CidReplacement = {
        videoID,
        oldCid,
        newCid,
        status: "inconclusive",
        reason: "verification_unavailable",
        duration: 0,
        algorithm: CID_ALGORITHM,
        evidence: null,
        checkedAt: Date.now(),
        retryAfter: 0,
        candidateSnapshotHash,
    };
    const ensureOwned = async () => {
        if (client.signal.aborted) throw new CidReportError(503, "verification_expired");
        try {
            if (await worker.valid()) return;
        } catch {
            throw new CidReportError(503, "redis_unavailable");
        }
        throw new CidReportError(503, "verification_expired");
    };
    const finish = async (status: "rejected" | "inconclusive", reason: string) => {
        result.status = status;
        result.reason = reason;
        result.checkedAt = Date.now();
        result.retryAfter = Date.now() + (status === "rejected" ? 86400000 : 600000);
        if (result.evidence) result.evidence.downloadedBytes = client.downloadedBytes;
        await cacheResult(result);
        return result;
    };
    try {
        const details = await client.getVideoPages(videoID);
        // Pagelist supplies the current CID and duration, not uploader metadata.
        // Retain the BV's known metadata; saveVideoInfo never overwrites an existing CID row.
        await saveVideoInfo({
            ...details,
            authorId: oldInfo.channelID,
            authorName: "",
            title: oldInfo.title,
            published: oldInfo.published,
        });
        const page = details.page[0];
        if (details.page.length !== 1 || page.page !== 1) return await finish("rejected", "multipart_video");
        if (page.cid !== newCid) return await finish("rejected", "new_cid_not_current");
        const duration = (result.duration = page.duration);
        if (duration < 60 || duration > 7200) return await finish("inconclusive", "unsupported_duration");
        if (source.some((s) => !Number.isFinite(s.videoDuration) || s.videoDuration <= 0 || Math.abs(s.videoDuration - duration) >= 1)) {
            return await finish("rejected", "duration_mismatch");
        }
        if (
            snapshot.some(
                (s) =>
                    !Number.isFinite(s.startTime) ||
                    !Number.isFinite(s.endTime) ||
                    s.startTime < 0 ||
                    s.endTime > duration + 1 ||
                    s.endTime < s.startTime,
            )
        )
            return await finish("rejected", "segment_out_of_bounds");

        const loaded = new Map<string, PreviewFingerprint>();
        const load = async (cid: string): Promise<PreviewFingerprint> => {
            if (loaded.has(cid)) return loaded.get(cid);
            const cached = await getPreviewFingerprint(videoID, cid);
            let fingerprint = cached;
            if (!cached || Math.abs(cached.duration - duration) >= 1 || !Array.isArray(cached.frames) || !Array.isArray(cached.imageUrls)) {
                try {
                    fingerprint = await client.getFingerprint(videoID, cid, duration);
                } catch (error) {
                    throw error instanceof PreviewUnavailable ? error : new PreviewUnavailable("preview_unavailable");
                }
                await savePreviewFingerprint(videoID, cid, fingerprint);
            }
            loaded.set(cid, fingerprint);
            return fingerprint;
        };
        const oldPreview = await load(oldCid),
            newPreview = await load(newCid);
        const comparison = verifyCidSegments(oldPreview, newPreview, source);
        result.evidence = comparison.evidence;
        if (comparison.status !== "accepted") return await finish(comparison.status, comparison.reason);
        let selected = source.filter((s) => comparison.evidence.segmentChecks.some((c) => c.UUID === s.UUID && c.status === "accepted"));

        // Preserve each UUID's original source and check it directly after successive replacements.
        const origins = await getMigrationOrigins(videoID, oldCid, selected);
        const originCids = [...new Set(origins.values())].filter((cid) => cid !== oldCid);
        if (originCids.length > 5) return await finish("inconclusive", "too_many_origins");
        result.evidence.originChecks = [];
        for (const cid of originCids) {
            const segments = selected.filter((s) => origins.get(s.UUID) === cid);
            const check = verifyCidSegments(await load(cid), newPreview, segments);
            result.evidence.originChecks.push({ cid, evidence: check.evidence });
            for (const failed of check.evidence.segmentChecks.filter((c) => c.status !== "accepted")) {
                const initial = result.evidence.segmentChecks.find((c) => c.UUID === failed.UUID);
                initial.status = failed.status;
                initial.reason = `origin_${failed.reason}`;
            }
            selected = selected.filter((s) => result.evidence.segmentChecks.some((c) => c.UUID === s.UUID && c.status === "accepted"));
        }
        if (!selected.length) {
            const failed = result.evidence.segmentChecks.find((c) => c.status === "inconclusive") ?? result.evidence.segmentChecks[0];
            return await finish(failed.status === "rejected" ? "rejected" : "inconclusive", failed.reason);
        }
        const latest = await client.getVideoPages(videoID);
        if (
            latest.page.length !== 1 ||
            latest.page[0].page !== 1 ||
            latest.page[0].cid !== newCid ||
            latest.page[0].duration !== duration
        ) {
            return await finish("inconclusive", "video_changed_during_verification");
        }
        await ensureOwned();
        result.status = "migrated";
        result.reason = selected.length === source.length ? "segments_migrated" : "segments_partially_migrated";
        result.checkedAt = Date.now();
        result.migrationId = randomUUID();
        result.migratedSegments = selected.map(({ UUID, startTime, endTime, category, actionType, videoDuration, timeSubmitted }) => ({
            UUID,
            originCid: origins.get(UUID),
            startTime,
            endTime,
            category,
            actionType,
            videoDuration,
            timeSubmitted,
        }));
        result.evidence.downloadedBytes = client.downloadedBytes;
        await commitCidMigration(result, snapshot, worker.valid);
        await invalidateMigrationCaches(result);
        return result;
    } catch (error) {
        if (error instanceof CidReportError) throw error;
        if (error instanceof Error && error.message === "cid_migration_snapshot_changed")
            throw new CidReportError(409, "segments_changed_during_verification");
        if (error instanceof Error && error.message === "cid_migration_lease_lost") throw new CidReportError(503, "verification_expired");
        if (error instanceof PreviewUnavailable) return await finish("inconclusive", error.message);
        // Database failures must propagate. The log is committed with the CID updates, so a retry
        // can establish the outcome even if a connection failed while acknowledging COMMIT.
        throw error;
    } finally {
        await worker.release();
    }
}
