import axios from "axios";
import { performance } from "perf_hooks";

export interface NginxVtsConfig {
    enabled: boolean;
    url: string;
    socketPath: string;
}

export interface NginxQpsSample {
    qps1m: number;
    requestCount: number;
    outBytes?: number;
    egressMbps1m?: number;
    windowSeconds: number;
    windowStartedAt: number;
    windowEndedAt: number;
}

export interface VtsCounters {
    requests: number;
    outBytes: number;
    loadedAt: number;
    sampledAt: number;
}

export const MIN_QPS_WINDOW_SECONDS = 45;
export const MAX_QPS_WINDOW_SECONDS = 75;

export async function readVtsCounters(options: NginxVtsConfig): Promise<VtsCounters> {
    const response = await axios.get(options.url, {
        socketPath: options.socketPath || undefined,
        proxy: false,
        timeout: 2000,
        maxRedirects: 0,
        maxContentLength: 1024 * 1024,
        responseType: "json",
    });
    const data = response.data;
    const api = data?.filterZones?.bsb_api_total?.api;
    const requests = api?.requestCounter ?? 0;
    const outBytes = api === undefined ? 0 : api.outBytes;
    if (
        !Number.isSafeInteger(requests) ||
        requests < 0 ||
        !Number.isSafeInteger(outBytes) ||
        outBytes < 0 ||
        !Number.isSafeInteger(data?.loadMsec) ||
        data.loadMsec <= 0 ||
        !Number.isSafeInteger(data?.nowMsec) ||
        data.nowMsec <= 0 ||
        typeof data?.moduleVersion !== "string"
    ) {
        throw new Error("Invalid Nginx VTS counters");
    }
    return { requests, outBytes, loadedAt: data.loadMsec, sampledAt: data.nowMsec };
}

export class NginxQpsSampler {
    private previous: (VtsCounters & { monotonicAt: number; source: string }) | null = null;

    constructor(
        private read = readVtsCounters,
        private clock = () => performance.now(),
    ) {}

    reset(): void {
        this.previous = null;
    }

    async sample(options: NginxVtsConfig): Promise<NginxQpsSample | null> {
        if (!options.enabled) {
            this.reset();
            return null;
        }
        try {
            const started = this.clock();
            const counters = await this.read(options);
            const current = {
                ...counters,
                monotonicAt: (started + this.clock()) / 2,
                source: JSON.stringify([options.url, options.socketPath]),
            };
            const previous = this.previous;
            // Sampling advances even if the subsequent report cannot be delivered.
            this.previous = current;
            if (!previous || previous.source !== current.source || previous.loadedAt !== current.loadedAt) return null;
            const elapsed = (current.monotonicAt - previous.monotonicAt) / 1000;
            const requestCount = current.requests - previous.requests;
            const outBytes = current.outBytes - previous.outBytes;
            const wallElapsed = (current.sampledAt - previous.sampledAt) / 1000;
            if (
                elapsed < MIN_QPS_WINDOW_SECONDS ||
                elapsed > MAX_QPS_WINDOW_SECONDS ||
                requestCount < 0 ||
                outBytes < 0 ||
                Math.abs(wallElapsed - elapsed) > 2
            )
                return null;
            const windowSeconds = Math.round(elapsed * 1000) / 1000;
            return {
                qps1m: Math.round((requestCount / windowSeconds) * 1000) / 1000,
                requestCount,
                outBytes,
                egressMbps1m: calculateEgressMbps(outBytes, windowSeconds),
                windowSeconds,
                windowStartedAt: previous.sampledAt,
                windowEndedAt: current.sampledAt,
            };
        } catch {
            // Never average across a failed read or turn unavailable metrics into zero.
            this.reset();
            return null;
        }
    }
}

export function calculateEgressMbps(outBytes: number, windowSeconds: number): number {
    const mbps = ((outBytes / windowSeconds) * 8) / 1000000;
    return Math.round(mbps * 1000000) / 1000000;
}
