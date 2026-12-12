BEGIN TRANSACTION;
CREATE INDEX IF NOT EXISTS "segment_daily_stats_contributor_date" ON "segment_daily_stats" ("contributor_public_id", "service", "stat_date");
UPDATE "config" SET value = 17 WHERE key = 'version';
COMMIT;
