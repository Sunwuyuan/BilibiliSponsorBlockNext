import { db } from "../databases/databases";
import { AtomicStatement } from "../databases/IDatabase";
import { executeAtomicBatch } from "../databases/atomicBatch";
import { Postgres } from "../databases/Postgres";
import { CidReplacement, MigratedSegment, MigrationCandidate } from "../types/cidReplacement.model";
import { VideoID } from "../types/segments.model";

export function getMigrationCandidates(videoID: VideoID, oldCid: string, newCid: string): Promise<MigrationCandidate[]> {
    return db.prepare(
        "all",
        `SELECT "UUID", "cid", "startTime", "endTime", "category", "actionType", "videoDuration", "timeSubmitted",
        CASE WHEN COALESCE("portUUID", '') <> '' OR COALESCE("ytbID", '') <> '' OR "userID" = 'PORT' THEN 1 ELSE 0 END AS "ported"
        FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" IN (?, ?) AND "service" = 'YouTube'
        AND "hidden" = 0 AND "shadowHidden" = 0 AND "votes" > -2 ORDER BY "UUID" LIMIT 1001`,
        [videoID, oldCid, newCid],
    );
}

export async function getLatestMigration(videoID: VideoID, oldCid: string, newCid: string): Promise<CidReplacement | null> {
    const row = await db.prepare(
        "get",
        `SELECT * FROM "cidMigrationLog" WHERE "videoID" = ? AND "oldCid" = ? AND "newCid" = ?
        ORDER BY "migratedAt" DESC, "id" DESC LIMIT 1`,
        [videoID, oldCid, newCid],
    );
    if (!row) return null;
    const evidence = JSON.parse(row.evidence);
    const partial = evidence?.segmentChecks?.some((c: { status: string }) => c.status !== "accepted");
    return {
        videoID,
        oldCid,
        newCid,
        status: "migrated",
        reason: partial ? "segments_partially_migrated" : "segments_migrated",
        duration: row.duration,
        algorithm: row.algorithm,
        checkedAt: Number(row.migratedAt),
        retryAfter: 0,
        migrationId: row.id,
        migratedSegments: JSON.parse(row.segments),
        evidence,
    };
}

export async function getMigrationOrigins(
    videoID: VideoID,
    currentCid: string,
    candidates: MigrationCandidate[],
): Promise<Map<string, string>> {
    const origins = new Map(candidates.map((s) => [s.UUID, currentCid]));
    const found = new Set<string>();
    const logs = await db.prepare(
        "all",
        `SELECT "segments" FROM "cidMigrationLog" WHERE "videoID" = ? AND "newCid" = ?
        ORDER BY "migratedAt" DESC, "id" DESC`,
        [videoID, currentCid],
    );
    for (const log of logs) {
        for (const segment of JSON.parse(log.segments) as MigratedSegment[]) {
            if (origins.has(segment.UUID) && !found.has(segment.UUID)) {
                origins.set(segment.UUID, segment.originCid);
                found.add(segment.UUID);
            }
        }
        if (found.size === origins.size) break;
    }
    return origins;
}

/** Only the verified UUID set moves. Log and public/private mutations commit together. */
export async function commitCidMigration(
    result: CidReplacement,
    snapshot: MigrationCandidate[],
    stillOwned: () => Promise<boolean>,
): Promise<void> {
    const statements: AtomicStatement[] = [];
    for (const s of snapshot) {
        statements.push({
            query: `SELECT "UUID" FROM public."sponsorTimes" WHERE "UUID" = ? AND "videoID" = ? AND "cid" = ?
                AND "startTime" = ? AND "endTime" = ? AND "category" = ? AND "actionType" = ? AND "videoDuration" = ?
                AND "timeSubmitted" = ? AND "service" = 'YouTube' AND "hidden" = 0 AND "shadowHidden" = 0 AND "votes" > -2
                AND (CASE WHEN COALESCE("portUUID", '') <> '' OR COALESCE("ytbID", '') <> '' OR "userID" = 'PORT' THEN 1 ELSE 0 END) = ?
                ${db instanceof Postgres ? "FOR UPDATE" : ""}`,
            params: [
                s.UUID,
                result.videoID,
                s.cid,
                s.startTime,
                s.endTime,
                s.category,
                s.actionType,
                s.videoDuration,
                s.timeSubmitted,
                s.ported,
            ],
            expected: { field: "UUID", value: s.UUID },
        });
    }
    for (const s of result.migratedSegments) {
        statements.push({
            query: `UPDATE public."sponsorTimes" SET "cid" = ? WHERE "UUID" = ? AND "videoID" = ? AND "cid" = ? RETURNING "UUID"`,
            params: [result.newCid, s.UUID, result.videoID, result.oldCid],
            expected: { field: "UUID", value: s.UUID },
        });
    }
    for (const time of new Set(result.migratedSegments.map((s) => s.timeSubmitted))) {
        // A submission batch can contain both migrated and retained UUIDs. Its private index must
        // exist under both CIDs in that case; a blanket UPDATE would break the retained records.
        statements.push({
            query: `INSERT INTO private."sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service")
                SELECT DISTINCT p."videoID", ?, p."hashedIP", p."timeSubmitted", p."service" FROM private."sponsorTimes" p
                WHERE p."videoID" = ? AND p."cid" = ? AND p."timeSubmitted" = ? AND p."service" = 'YouTube'
                AND NOT EXISTS (SELECT 1 FROM private."sponsorTimes" n WHERE n."videoID" = p."videoID" AND n."cid" = ?
                    AND n."hashedIP" = p."hashedIP" AND n."timeSubmitted" = p."timeSubmitted" AND n."service" = p."service")`,
            params: [result.newCid, result.videoID, result.oldCid, time, result.newCid],
        });
        statements.push({
            query: `DELETE FROM private."sponsorTimes" WHERE "videoID" = ? AND "cid" = ? AND "timeSubmitted" = ? AND "service" = 'YouTube'
                AND NOT EXISTS (SELECT 1 FROM public."sponsorTimes" s WHERE s."videoID" = ? AND s."cid" = ? AND s."timeSubmitted" = ? AND s."service" = 'YouTube')`,
            params: [result.videoID, result.oldCid, time, result.videoID, result.oldCid, time],
        });
    }
    statements.push({
        query: `INSERT INTO public."cidMigrationLog" ("id", "videoID", "oldCid", "newCid", "migratedAt", "algorithm", "duration", "evidence", "segments")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
            result.migrationId,
            result.videoID,
            result.oldCid,
            result.newCid,
            result.checkedAt,
            result.algorithm,
            result.duration,
            JSON.stringify(result.evidence),
            JSON.stringify(result.migratedSegments),
        ],
    });
    await executeAtomicBatch(statements, stillOwned);
}
