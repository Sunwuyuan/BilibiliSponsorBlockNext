import { createHash, randomUUID } from "crypto";
import { constants, promises as fs } from "fs";
import path from "path";
import { config } from "../../config";
import { Logger } from "../../utils/logger";

const MAX_ENTRY_BYTES = 1024 * 1024;
const SWEEP_MS = 3600000;
const OWNED_FILE = /^[a-f0-9]{64}\.json$/;
const TEMP_FILE = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/;

/** Disposable files, never migration authority. One directory belongs to one primary process. */
export class CidDiskCache {
    private queue: Promise<unknown> = Promise.resolve();
    private timer: NodeJS.Timeout;

    constructor(
        readonly directory: string,
        readonly maxBytes: number,
        readonly maxEntries: number,
    ) {
        if (!directory || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(maxEntries) || maxEntries <= 0)
            throw new Error("invalid_cid_disk_cache_config");
        this.timer = setInterval(() => void this.cleanup(), SWEEP_MS);
        this.timer.unref();
        void this.cleanup();
    }

    close(): void {
        clearInterval(this.timer);
    }

    filePath(key: string): string {
        return path.join(this.directory, `${createHash("sha256").update(key).digest("hex")}.json`);
    }

    private serial<T>(work: () => Promise<T>): Promise<T> {
        const next = this.queue.then(work);
        this.queue = next.catch(() => undefined);
        return next;
    }

    get<T>(key: string): Promise<T | null> {
        return this.serial(async () => {
            const file = this.filePath(key);
            let handle: Awaited<ReturnType<typeof fs.open>>;
            try {
                handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES || stat.mtimeMs <= Date.now()) return null;
                const entry = JSON.parse(await handle.readFile("utf8"));
                if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= Date.now()) return null;
                return entry.value ?? null;
            } catch {
                return null;
            } finally {
                await handle?.close();
            }
        });
    }

    set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        return this.serial(async () => {
            let temporary: string;
            try {
                if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
                const expiresAt = Date.now() + ttlSeconds * 1000;
                const bytes = Buffer.from(JSON.stringify({ expiresAt, value }));
                if (bytes.length > Math.min(MAX_ENTRY_BYTES, this.maxBytes)) return;
                await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
                // Reserve space before writing, including the temporary file used for atomic rename.
                await this.prune(bytes.length, 1);
                const target = this.filePath(key);
                temporary = target.replace(/\.json$/, `.${randomUUID()}.tmp`);
                await fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
                const expiry = new Date(expiresAt);
                await fs.utimes(temporary, expiry, expiry);
                await fs.rename(temporary, target);
            } catch (error) {
                Logger.warn(`CID disk cache write failed: ${error}`);
            } finally {
                if (temporary) await fs.unlink(temporary).catch(() => undefined);
            }
        });
    }

    async delete(key: string): Promise<void> {
        await this.serial(() => fs.unlink(this.filePath(key)).catch(() => undefined));
    }

    async cleanup(): Promise<void> {
        await this.serial(async () => {
            try {
                await this.prune(0, 0);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") Logger.warn(`CID disk cache cleanup failed: ${error}`);
            }
        });
    }

    private async prune(reserveBytes: number, reserveEntries: number): Promise<void> {
        const entries: { file: string; size: number; expiresAt: number }[] = [];
        let total = reserveBytes;
        const now = Date.now();
        // Read only metadata, not thousands of fingerprints into the Node heap.
        const directory = await fs.opendir(this.directory);
        for await (const item of directory) {
            if (!OWNED_FILE.test(item.name) && !TEMP_FILE.test(item.name)) continue;
            const file = path.join(this.directory, item.name);
            const stat = await fs.lstat(file).catch((e) => {
                if (e.code !== "ENOENT") throw e;
                return null;
            });
            if (!stat) continue;
            // All writes are serialized; leftover temporary files belong to interrupted writes.
            if (TEMP_FILE.test(item.name) || !stat.isFile() || stat.mtimeMs <= now || stat.size > MAX_ENTRY_BYTES) {
                await fs.unlink(file);
                continue;
            }
            entries.push({ file, size: stat.size, expiresAt: stat.mtimeMs });
            total += stat.size;
        }
        entries.sort((a, b) => a.expiresAt - b.expiresAt);
        let count = entries.length + reserveEntries;
        for (const entry of entries) {
            if (total <= this.maxBytes && count <= this.maxEntries) break;
            await fs.unlink(entry.file);
            total -= entry.size;
            count--;
        }
    }
}

let instance: CidDiskCache;
export function getCidDiskCache(): CidDiskCache {
    const c = config.cidReplacement;
    if (
        !instance ||
        instance.directory !== c.cacheDirectory ||
        instance.maxBytes !== c.cacheMaxBytes ||
        instance.maxEntries !== c.cacheMaxEntries
    ) {
        instance?.close();
        instance = new CidDiskCache(c.cacheDirectory, c.cacheMaxBytes, c.cacheMaxEntries);
    }
    return instance;
}
