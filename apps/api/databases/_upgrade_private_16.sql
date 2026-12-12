BEGIN TRANSACTION;

-- Daily collection only: no automatic expiry before downstream rollups exist.
CREATE TABLE "segment_daily_stats" (
    "stat_date" DATE NOT NULL,
    "service" TEXT NOT NULL,
    "segment_uuid" TEXT NOT NULL,
    "contributor_public_id" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "action_type" TEXT NOT NULL,
    "skip_count" BIGINT NOT NULL CHECK ("skip_count" >= 0),
    "saved_ms" BIGINT NOT NULL CHECK ("saved_ms" >= 0),
    "updated_at" BIGINT NOT NULL,
    PRIMARY KEY ("stat_date", "service", "segment_uuid", "category", "action_type")
);

UPDATE "config" SET value = 16 WHERE key = 'version';
COMMIT;
