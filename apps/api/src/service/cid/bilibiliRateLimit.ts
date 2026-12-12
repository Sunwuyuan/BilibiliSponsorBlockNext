import { setTimeout as sleep } from "timers/promises";
import { config } from "../../config";
import redis from "../redis/redis";
import { PreviewUnavailable } from "./previewErrors";

export const BILIBILI_COOLDOWN_KEY = "cidMigration.bilibili.cooldown.v1";
export const BILIBILI_INTERVAL_KEYS = {
    api: "cidMigration.bilibili.api.v1",
    cdn: "cidMigration.bilibili.cdn.v1",
};
const INTERVAL_MS = { api: 8000, cdn: 500 };
const COOLDOWN_MS = 10 * 60 * 1000;

export class BilibiliRequestBlocked extends PreviewUnavailable {}

// Redis TTLs use one clock across workers. A waiting request reserves no future slots.
const CLAIM = `
local cooldown = redis.call('PTTL', KEYS[1])
if cooldown == -1 then return -600000 end
if cooldown > 0 then return -cooldown end
if redis.call('SET', KEYS[2], '1', 'NX', 'PX', ARGV[1]) then return 0 end
return math.max(1, redis.call('PTTL', KEYS[2]))`;

async function command(args: string[]): Promise<number> {
    if (!config.redis?.enabled) throw new BilibiliRequestBlocked("bilibili_rate_limit_unavailable");
    try {
        const reply = await redis.sendCommand(args);
        if (typeof reply !== "number" || !Number.isSafeInteger(reply)) throw new Error("invalid_rate_limit_reply");
        return reply;
    } catch {
        // Never turn a Redis failure into unthrottled upstream traffic.
        throw new BilibiliRequestBlocked("bilibili_rate_limit_unavailable");
    }
}

/** Shared across CID reports and configured API endpoints; bounded by the report's deadline. */
export async function waitForBilibiliRequest(kind: "api" | "cdn", signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
        const wait = await command(["EVAL", CLAIM, "2", BILIBILI_COOLDOWN_KEY, BILIBILI_INTERVAL_KEYS[kind], String(INTERVAL_MS[kind])]);
        signal.throwIfAborted();
        if (wait < 0) throw new BilibiliRequestBlocked("bilibili_rate_limited");
        if (wait === 0) return;
        await sleep(wait, undefined, { signal });
    }
    signal.throwIfAborted();
}

/** Risk responses stop the whole CID pipeline, including fallback and CDN requests. */
export async function coolDownBilibiliRequests(retryAfter?: unknown): Promise<void> {
    let delay = COOLDOWN_MS;
    if (typeof retryAfter === "string" || typeof retryAfter === "number") {
        const seconds = Number(retryAfter);
        const hinted = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(retryAfter)) - Date.now();
        if (Number.isSafeInteger(Math.ceil(hinted)) && hinted > delay) delay = Math.ceil(hinted);
    }
    await command([
        "EVAL",
        `
local current = redis.call('PTTL', KEYS[1])
if current ~= -1 and current < tonumber(ARGV[1]) then
    redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
end
return 1`,
        "1",
        BILIBILI_COOLDOWN_KEY,
        String(delay),
    ]);
}
