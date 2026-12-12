import axios from "axios";
import { Response } from "express";
import { config } from "../config";
import { CloudflareCacheConfig } from "../types/config.model";
import { VideoIDHash } from "../types/segments.model";
import { Logger } from "../utils/logger";

const BROWSER_CACHE_CONTROL = "no-cache";
const EDGE_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=60";
const PRIVATE_CACHE_CONTROL = "no-store";
const CACHE_TAG_PREFIX = "sb-segments-";

export function getSegmentCacheTag(hashPrefix: VideoIDHash): string {
    return `${CACHE_TAG_PREFIX}${hashPrefix.substring(0, 4).toLowerCase()}`;
}

export function setSegmentCacheHeaders(res: Response, hashPrefix: VideoIDHash): void {
    res.set("Cache-Control", BROWSER_CACHE_CONTROL);
    res.set("Cloudflare-CDN-Cache-Control", EDGE_CACHE_CONTROL);
    res.set("Cache-Tag", getSegmentCacheTag(hashPrefix));
}

export function setPrivateSegmentCacheHeaders(res: Response): void {
    res.set("Cache-Control", PRIVATE_CACHE_CONTROL);
    res.set("Cloudflare-CDN-Cache-Control", PRIVATE_CACHE_CONTROL);
}

/** Dashboard snapshots expire at their origin cache window, including midnight. */
export function setContributionCacheHeaders(res: Response, remainingSeconds = 0): void {
    const remaining = Math.max(0, Math.min(300, Math.floor(remainingSeconds)));
    if (!remaining) {
        setPrivateSegmentCacheHeaders(res);
        return;
    }
    res.set("Cache-Control", `public, max-age=${Math.min(60, remaining)}, s-maxage=${remaining}`);
    res.set("Cloudflare-CDN-Cache-Control", `public, max-age=${remaining}, must-revalidate`);
}

export class CloudflareCachePurger {
    private readonly pendingTags = new Set<string>();
    private timer: NodeJS.Timeout | null = null;
    private flushing = false;
    private lastFlushAttempt = 0;

    public constructor(private readonly purgeConfig: CloudflareCacheConfig) {
        if (purgeConfig.enabled && !this.isConfigured()) {
            Logger.warn("Cloudflare cache purge is enabled but zoneId or apiToken is missing; cache tags will not be purged.");
        }
    }

    public enqueue(hashPrefix: VideoIDHash): void {
        if (!this.isConfigured()) return;

        this.pendingTags.add(getSegmentCacheTag(hashPrefix));
        this.schedule(this.purgeConfig.purgeBatchDelayMs);
    }

    public async flush(): Promise<void> {
        if (!this.isConfigured() || this.flushing || this.pendingTags.size === 0) return;

        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }

        this.flushing = true;
        this.lastFlushAttempt = Date.now();
        const tags = [...this.pendingTags].slice(0, this.purgeConfig.purgeBatchSize);
        tags.forEach((tag) => this.pendingTags.delete(tag));

        try {
            const response = await axios.post(
                `https://api.cloudflare.com/client/v4/zones/${this.purgeConfig.zoneId}/purge_cache`,
                { tags },
                {
                    headers: {
                        Authorization: `Bearer ${this.purgeConfig.apiToken}`,
                        "Content-Type": "application/json",
                    },
                    timeout: 10000,
                },
            );

            if (!response.data?.success) {
                throw new Error(JSON.stringify(response.data?.errors ?? response.data));
            }
        } catch (err) {
            tags.forEach((tag) => this.pendingTags.add(tag));
            Logger.error(`Cloudflare cache purge failed: ${err}`);
            this.schedule(this.purgeConfig.purgeRetryMs);
        } finally {
            this.flushing = false;
        }

        if (this.pendingTags.size > 0 && !this.timer) {
            this.schedule(this.purgeConfig.purgeBatchDelayMs);
        }
    }

    private isConfigured(): boolean {
        return Boolean(this.purgeConfig.enabled && this.purgeConfig.zoneId && this.purgeConfig.apiToken);
    }

    private schedule(requestedDelay: number): void {
        if (this.timer) return;

        const sinceLastFlush = Date.now() - this.lastFlushAttempt;
        const rateLimitDelay = Math.max(0, this.purgeConfig.purgeMinIntervalMs - sinceLastFlush);
        this.timer = setTimeout(() => void this.flush(), Math.max(requestedDelay, rateLimitDelay));
        this.timer.unref();
    }
}

export const cloudflareCachePurger = new CloudflareCachePurger(config.cloudflareCache);
