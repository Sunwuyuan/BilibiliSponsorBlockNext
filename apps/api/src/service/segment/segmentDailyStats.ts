import { config } from "../../config";
import { db, privateDB } from "../../databases/databases";
import { withTransaction } from "../../databases/transaction";
import { ActionType } from "../../types/segments.model";

interface ViewedSegment {
    UUID: string;
    userID: string;
    service: string;
    category: string;
    actionType: string;
    startTime: number;
    endTime: number;
}

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
});

const updateViews = `UPDATE public."sponsorTimes" SET views = views + 1 WHERE "UUID" = ? AND "shadowHidden" != 1
    RETURNING "UUID", "userID", "service", "category", "actionType", "startTime", "endTime"`;

const recordDailySkip = `INSERT INTO private."segment_daily_stats"
    ("stat_date", "service", "segment_uuid", "contributor_public_id", "category", "action_type",
     "skip_count", "saved_ms", "updated_at")
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT ("stat_date", "service", "segment_uuid", "category", "action_type") DO UPDATE SET
        "skip_count" = "segment_daily_stats"."skip_count" + excluded."skip_count",
        "saved_ms" = "segment_daily_stats"."saved_ms" + excluded."saved_ms",
        "updated_at" = CASE WHEN excluded."updated_at" > "segment_daily_stats"."updated_at"
            THEN excluded."updated_at" ELSE "segment_daily_stats"."updated_at" END`;

function dailySkipValues(segment: ViewedSegment, receivedAt: number): (string | number)[] | null {
    // Preserve legacy view counting for other actions, without calling them time-saving skips.
    if (!segment || segment.actionType !== ActionType.Skip) return null;
    const duration = segment.endTime - segment.startTime;
    const cap = config.maxRewardTimePerSegmentInSeconds;
    const savedMs = Number.isFinite(duration) && Number.isFinite(cap) ? Math.round(Math.max(0, Math.min(duration, cap)) * 1000) : 0;
    return [
        dayFormatter.format(receivedAt),
        segment.service,
        segment.UUID,
        segment.userID,
        segment.category,
        segment.actionType,
        savedMs,
        receivedAt,
    ];
}

/** PostgreSQL commits both counters together; SQLite retains the legacy CI path. */
export async function recordSegmentView(UUID: string): Promise<void> {
    const receivedAt = Date.now();
    await withTransaction(async (connection) => {
        const segment = (await (connection ?? db).prepare("get", updateViews, [UUID])) as ViewedSegment;
        const values = dailySkipValues(segment, receivedAt);
        if (values) await (connection ?? privateDB).prepare("run", recordDailySkip, values);
    });
}
