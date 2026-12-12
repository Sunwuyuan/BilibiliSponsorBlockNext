import { db, privateDB } from "../databases/databases";
import { QueryExecutor } from "../databases/transaction";
import { Category, DBSegment, HashedIP, SegmentUUID, Service, VideoID } from "../types/segments.model";
import { HashedUserID } from "../types/user.model";

export interface StoredVote {
    userID?: HashedUserID;
    type: number;
}

export interface CategoryVoteInfo {
    votes: number;
    category: Category;
}

export interface SubmissionVoteInfo {
    userID: HashedUserID;
    timeSubmitted: number;
    votes: number;
}

export function findSegmentForVote(UUID: SegmentUUID, connection: QueryExecutor = db): Promise<DBSegment> {
    return connection.prepare("get", `SELECT * FROM public."sponsorTimes" WHERE "UUID" = ?${connection === db ? "" : " FOR UPDATE"}`, [
        UUID,
    ]) as Promise<DBSegment>;
}

export function findActiveVoteWarnings(
    userID: HashedUserID,
    issuedAfter: number,
    connection: QueryExecutor = db,
): Promise<{ reason: string }[]> {
    return connection.prepare(
        "all",
        `SELECT "reason" FROM public."warnings" WHERE "userID" = ? AND "issueTime" > ? AND enabled = 1 AND type = 0`,
        [userID, issuedAfter],
    ) as Promise<{ reason: string }[]>;
}

export function findExistingVote(
    userID: HashedUserID,
    UUID: SegmentUUID,
    connection: QueryExecutor = privateDB,
    actor: HashedUserID = userID,
): Promise<StoredVote> {
    return connection.prepare(
        "get",
        `SELECT "type", "userID" FROM private."votes" WHERE "UUID" = ? AND ("userID" = ? OR "normalUserID" = ?) ORDER BY CASE WHEN "userID" = ? THEN 0 ELSE 1 END LIMIT 1`,
        [UUID, userID, actor, userID],
        { useReplica: false },
    ) as Promise<StoredVote>;
}

export async function hasEligibleSubmission(userID: HashedUserID, category: Category, connection: QueryExecutor = db): Promise<boolean> {
    const row = await connection.prepare(
        "get",
        `SELECT "userID" FROM public."sponsorTimes" WHERE "userID" = ? AND "category" = ?
        AND "votes" > -2 AND "hidden" = 0 AND "shadowHidden" = 0 LIMIT 1`,
        [userID, category],
        { useReplica: false },
    );
    return row !== undefined;
}

export async function hasVoteFromSameIP(
    UUID: SegmentUUID,
    hashedIP: HashedIP,
    exceptUserID: HashedUserID,
    connection: QueryExecutor = privateDB,
): Promise<boolean> {
    const row = await connection.prepare(
        "get",
        `SELECT "UUID" FROM private."votes" WHERE "UUID" = ? AND "hashedIP" = ? AND "userID" != ?`,
        [UUID, hashedIP, exceptUserID],
        { useReplica: false },
    );
    return row !== undefined;
}

export function savePrivateVote(
    exists: boolean,
    UUID: SegmentUUID,
    voteUserID: HashedUserID,
    hashedIP: HashedIP,
    type: number,
    normalUserID: HashedUserID,
    originalType: number,
    connection: QueryExecutor = privateDB,
): Promise<void> {
    return (
        exists
            ? connection.prepare("run", `UPDATE private."votes" SET "type" = ?, "originalType" = ? WHERE "userID" = ? AND "UUID" = ?`, [
                  type,
                  originalType,
                  voteUserID,
                  UUID,
              ])
            : connection.prepare(
                  "run",
                  `INSERT INTO private."votes" ("UUID", "userID", "hashedIP", "type", "normalUserID", "originalType") VALUES(?, ?, ?, ?, ?, ?)`,
                  [UUID, voteUserID, hashedIP, type, normalUserID, originalType],
              )
    ) as Promise<void>;
}

export function incrementSegmentVotes(UUID: SegmentUUID, amount: number, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "votes" = "votes" + ? WHERE "UUID" = ?`, [
        amount,
        UUID,
    ]) as Promise<void>;
}

export function unhideSegment(UUID: SegmentUUID, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "hidden" = 0 WHERE "UUID" = ?`, [UUID]) as Promise<void>;
}

export function approveSegment(UUID: SegmentUUID, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "locked" = 1, "hidden" = 0, "shadowHidden" = 0 WHERE "UUID" = ?`, [
        UUID,
    ]) as Promise<void>;
}

export function unlockSegment(UUID: SegmentUUID, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "locked" = 0 WHERE "UUID" = ?`, [UUID]) as Promise<void>;
}

export async function isSegmentCategoryLocked(segment: DBSegment, connection: QueryExecutor = db): Promise<boolean> {
    const row = await connection.prepare(
        "get",
        `SELECT "category" FROM public."lockCategories" WHERE
        "videoID" = ? AND "service" = ? AND "category" = ? AND "actionType" = ?`,
        [segment.videoID, segment.service, segment.category, segment.actionType],
        { useReplica: false },
    );
    return Boolean(row);
}

export async function isCategoryLocked(
    videoID: VideoID,
    service: Service,
    category: Category,
    connection: QueryExecutor = db,
): Promise<boolean> {
    const row = await connection.prepare(
        "get",
        `SELECT "videoID", "category" FROM public."lockCategories" WHERE "videoID" = ? AND "service" = ? AND "category" = ?`,
        [videoID, service, category],
        { useReplica: false },
    );
    return Boolean(row);
}

export function findUserCategoryVote(
    UUID: SegmentUUID,
    userID: HashedUserID,
    connection: QueryExecutor = privateDB,
): Promise<CategoryVoteInfo> {
    return connection.prepare(
        "get",
        `SELECT count(*) AS "votes", "category" FROM private."categoryVotes" WHERE "UUID" = ? AND "userID" = ? GROUP BY "category"`,
        [UUID, userID],
        { useReplica: false },
    ) as Promise<CategoryVoteInfo>;
}

export function findCategoryVote(UUID: SegmentUUID, category: Category, connection: QueryExecutor = db): Promise<{ votes: number }> {
    return connection.prepare("get", `SELECT "votes" FROM public."categoryVotes" WHERE "UUID" = ? AND "category" = ?`, [UUID, category], {
        useReplica: false,
    }) as Promise<{ votes: number }>;
}

export async function addCategoryVote(
    UUID: SegmentUUID,
    category: Category,
    amount: number,
    connection: QueryExecutor = db,
): Promise<void> {
    const existing = await connection.prepare(
        "get",
        `SELECT count(*) AS "count" FROM public."categoryVotes" WHERE "UUID" = ? AND "category" = ?`,
        [UUID, category],
    );
    if (existing.count > 0) {
        await connection.prepare("run", `UPDATE public."categoryVotes" SET "votes" = "votes" + ? WHERE "UUID" = ? AND "category" = ?`, [
            amount,
            UUID,
            category,
        ]);
    } else {
        await connection.prepare("run", `INSERT INTO public."categoryVotes" ("UUID", "category", "votes") VALUES(?, ?, ?)`, [
            UUID,
            category,
            amount,
        ]);
    }
}

export function subtractCategoryVote(UUID: SegmentUUID, category: Category, amount: number, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."categoryVotes" SET "votes" = "votes" - ? WHERE "UUID" = ? AND "category" = ?`, [
        amount,
        UUID,
        category,
    ]) as Promise<void>;
}

export function savePrivateCategoryVote(
    exists: boolean,
    UUID: SegmentUUID,
    userID: HashedUserID,
    hashedIP: HashedIP,
    category: Category,
    timeSubmitted: number,
    connection: QueryExecutor = privateDB,
): Promise<void> {
    return (
        exists
            ? connection.prepare(
                  "run",
                  `UPDATE private."categoryVotes" SET "category" = ?, "timeSubmitted" = ?, "hashedIP" = ? WHERE "userID" = ? AND "UUID" = ?`,
                  [category, timeSubmitted, hashedIP, userID, UUID],
              )
            : connection.prepare(
                  "run",
                  `INSERT INTO private."categoryVotes" ("UUID", "userID", "hashedIP", "category", "timeSubmitted") VALUES(?, ?, ?, ?, ?)`,
                  [UUID, userID, hashedIP, category, timeSubmitted],
              )
    ) as Promise<void>;
}

export function findSubmissionVoteInfo(UUID: SegmentUUID, connection: QueryExecutor = db): Promise<SubmissionVoteInfo> {
    return connection.prepare("get", `SELECT "userID", "timeSubmitted", "votes" FROM public."sponsorTimes" WHERE "UUID" = ?`, [UUID], {
        useReplica: false,
    }) as Promise<SubmissionVoteInfo>;
}

export async function addSubmissionCategoryBaseline(
    UUID: SegmentUUID,
    category: Category,
    votes: number,
    submission: SubmissionVoteInfo,
    connection: QueryExecutor = db,
): Promise<void> {
    await connection.prepare("run", `INSERT INTO public."categoryVotes" ("UUID", "category", "votes") VALUES(?, ?, ?)`, [
        UUID,
        category,
        votes,
    ]);
    await (connection === db ? privateDB : connection).prepare(
        "run",
        `INSERT INTO private."categoryVotes" ("UUID", "userID", "hashedIP", "category", "timeSubmitted") VALUES(?, ?, ?, ?, ?)`,
        [UUID, submission.userID, "unknown", category, submission.timeSubmitted],
    );
}

export function updateSegmentCategory(UUID: SegmentUUID, category: Category, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "category" = ? WHERE "UUID" = ?`, [category, UUID]) as Promise<void>;
}
