BEGIN TRANSACTION;

CREATE TABLE IF NOT EXISTS "mirrors" (
    "mirrorId" TEXT NOT NULL PRIMARY KEY,
    "url" TEXT NOT NULL UNIQUE,
    "publicKey" TEXT NOT NULL,
    "enabled" INTEGER NOT NULL DEFAULT 1,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" INTEGER NOT NULL
);

UPDATE "config" SET value = 44 WHERE key = 'version';

COMMIT;
