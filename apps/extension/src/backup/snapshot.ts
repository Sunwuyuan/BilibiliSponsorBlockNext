/**
 * Cloud backup snapshot format shared by every backup provider.
 * Only user-authored data is included; caches and runtime bookkeeping stay local.
 */

export const BACKUP_FORMAT = "bsb-next-backup";
export const BACKUP_SCHEMA_VERSION = 1;

/** Local-only keys worth carrying across devices. Everything else in local storage is cache or state. */
export const BACKUP_LOCAL_KEYS = [
    "uploaderSkipRules",
    "customSkipSound",
    "unsubmittedSegments",
    "videoPageCidMap",
] as const;

/** The private submission identity is only backed up when the user explicitly opts in. */
export const PRIVATE_SYNC_KEYS = ["userID"] as const;

export interface BackupSnapshot {
    format: typeof BACKUP_FORMAT;
    schemaVersion: number;
    createdAt: string;
    extensionVersion: string;
    includesUserID: boolean;
    sync: Record<string, unknown>;
    local: Record<string, unknown>;
}

export interface BackupSnapshotSummary {
    createdAt: string;
    extensionVersion: string;
    includesUserID: boolean;
    syncKeyCount: number;
    localKeys: string[];
}

export class BackupFormatError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "BackupFormatError";
    }
}

function clone<T>(value: T): T {
    return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function backupSettings(defaults: object, values: object): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(values).filter(([key]) => Object.prototype.hasOwnProperty.call(defaults, key)),
    );
}

export function createBackupSnapshot(
    sync: Record<string, unknown>,
    local: Record<string, unknown>,
    options: { includeUserID: boolean; extensionVersion: string; now?: Date },
): BackupSnapshot {
    const syncCopy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sync ?? {})) {
        if (value === undefined) continue;
        if (!options.includeUserID && (PRIVATE_SYNC_KEYS as readonly string[]).includes(key)) continue;
        syncCopy[key] = clone(value);
    }

    const localCopy: Record<string, unknown> = {};
    for (const key of BACKUP_LOCAL_KEYS) {
        const value = local?.[key];
        if (value === undefined || value === null) continue;
        localCopy[key] = clone(value);
    }

    return {
        format: BACKUP_FORMAT,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        createdAt: (options.now ?? new Date()).toISOString(),
        extensionVersion: options.extensionVersion,
        includesUserID: options.includeUserID && typeof syncCopy.userID === "string" && syncCopy.userID !== "",
        sync: syncCopy,
        local: localCopy,
    };
}

export function parseBackupSnapshot(text: string): BackupSnapshot {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new BackupFormatError("Backup is not valid JSON");
    }

    if (!isPlainObject(parsed) || parsed.format !== BACKUP_FORMAT) {
        throw new BackupFormatError("Not a BilibiliSponsorBlockNext backup");
    }
    if (parsed.schemaVersion !== BACKUP_SCHEMA_VERSION) {
        throw new BackupFormatError("Unsupported backup version");
    }
    if (!isPlainObject(parsed.sync) || !isPlainObject(parsed.local)) {
        throw new BackupFormatError("Backup is missing settings");
    }

    return {
        format: BACKUP_FORMAT,
        schemaVersion: parsed.schemaVersion,
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
        extensionVersion: typeof parsed.extensionVersion === "string" ? parsed.extensionVersion : "",
        includesUserID:
            parsed.includesUserID === true && typeof parsed.sync.userID === "string" && !!parsed.sync.userID,
        sync: parsed.sync,
        local: parsed.local,
    };
}

export function summarizeBackupSnapshot(snapshot: BackupSnapshot): BackupSnapshotSummary {
    return {
        createdAt: snapshot.createdAt,
        extensionVersion: snapshot.extensionVersion,
        includesUserID: snapshot.includesUserID,
        syncKeyCount: Object.keys(snapshot.sync).length,
        localKeys: (BACKUP_LOCAL_KEYS as readonly string[]).filter((key) => key in snapshot.local),
    };
}

/**
 * Writes a snapshot through the config proxies. Unknown sync keys are dropped so a
 * backup from another build cannot plant stale settings, and the user ID is only
 * replaced when the backup explicitly carries one.
 */
export function applyBackupSnapshot(
    snapshot: BackupSnapshot,
    target: { config: Record<string, unknown>; local: Record<string, unknown> },
    knownSyncKeys: Iterable<string>,
): { syncKeys: string[]; localKeys: string[] } {
    const known = new Set(knownSyncKeys);
    const syncKeys: string[] = [];
    for (const [key, value] of Object.entries(snapshot.sync)) {
        if (!known.has(key)) continue;
        if ((PRIVATE_SYNC_KEYS as readonly string[]).includes(key) && !snapshot.includesUserID) continue;
        target.config[key] = clone(value);
        syncKeys.push(key);
    }

    const localKeys: string[] = [];
    for (const key of BACKUP_LOCAL_KEYS) {
        if (!(key in snapshot.local)) continue;
        target.local[key] = clone(snapshot.local[key]);
        localKeys.push(key);
    }

    return { syncKeys, localKeys };
}
