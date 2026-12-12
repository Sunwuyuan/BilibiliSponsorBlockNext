BEGIN TRANSACTION;

-- Successful migration events only. Temporary state uses expiring files and a Redis worker lease.
CREATE TABLE "cidMigrationLog" (
    "id" TEXT PRIMARY KEY,
    "videoID" TEXT NOT NULL,
    "oldCid" TEXT NOT NULL,
    "newCid" TEXT NOT NULL,
    "migratedAt" BIGINT NOT NULL,
    "duration" REAL NOT NULL,
    "algorithm" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "segments" TEXT NOT NULL
);

CREATE INDEX "cidMigrationLog_video_pair" ON "cidMigrationLog" ("videoID", "oldCid", "newCid", "migratedAt");

UPDATE "config" SET value = 45 WHERE key = 'version';
COMMIT;
