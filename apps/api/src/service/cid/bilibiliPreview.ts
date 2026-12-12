import axios from "axios";
import sharp from "sharp";
import { Agent } from "https";
import { setTimeout as sleep } from "timers/promises";
import { Logger } from "../../utils/logger";
import { HttpsProxyAgent } from "https-proxy-agent";
import { config } from "../../config";
import { PreviewFingerprint, PreviewFrame } from "../../types/cidReplacement.model";
import { VideoDetail } from "../api/getVideoDetails";
import { BilibiliRequestBlocked, coolDownBilibiliRequests, waitForBilibiliRequest } from "./bilibiliRateLimit";
import { PreviewUnavailable } from "./previewErrors";
import { ConnectionOptions } from "tls";

export { PreviewUnavailable } from "./previewErrors";

const MAX_ATTEMPTS = 3;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const TRANSIENT_ERRORS = new Set(["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ERR_SSL_BAD_RECORD_TYPE"]);
const RISK_CODES = new Set([-101, -352, -401, -403, -412, -509, -799]);

export function previewUrl(input: unknown): string {
    if (typeof input !== "string") throw new PreviewUnavailable("invalid_preview_url");
    const url = new URL(input.startsWith("//") ? `https:${input}` : input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || !url.hostname.endsWith(".hdslb.com"))
        throw new PreviewUnavailable("invalid_preview_host");
    url.protocol = "https:";
    return url.href;
}

/** One report shares a deadline and byte budget across both CIDs and API fallbacks. */
export class BilibiliPreviewClient {
    readonly signal = AbortSignal.timeout(60000);
    downloadedBytes = 0;
    private reservedBytes = 0;
    private apiProxyAgent: HttpsProxyAgent<string>;

    private proxyAgent(address: string, reason: string, tlsOptions: Pick<ConnectionOptions, "maxVersion"> = {}): HttpsProxyAgent<string> {
        const proxy = address?.trim();
        if (!proxy) return null;
        try {
            const url = new URL(proxy);
            if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) {
                throw new Error("invalid proxy URL");
            }
            const agent = new HttpsProxyAgent(proxy, { timeout: 10000 });
            if (tlsOptions.maxVersion) {
                // Constructor TLS options cover the proxy hop; destination TLS uses connect options.
                const connect = agent.connect.bind(agent);
                agent.connect = (request, options) => connect(request, Object.assign({}, options, tlsOptions));
            }
            return agent;
        } catch {
            // Never disclose credentials or silently change a configured proxy route.
            throw new PreviewUnavailable(reason);
        }
    }

    private async fetch(url: string, limit: number, kind: "api" | "cdn" = "cdn"): Promise<Buffer> {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            this.signal.throwIfAborted();
            const remaining = MAX_BYTES - Math.max(this.reservedBytes, this.downloadedBytes);
            if (remaining <= 0) throw new PreviewUnavailable("preview_byte_budget_exceeded");
            // Failed transfers keep their full reservation; cancellation may hide received bytes.
            const allowance = Math.min(limit, remaining);
            this.reservedBytes += allowance;
            await waitForBilibiliRequest(kind, this.signal);
            const started = Date.now();
            const deadline = AbortSignal.timeout(10000);
            const signal = AbortSignal.any([this.signal, deadline]);
            const tlsVersion = kind === "cdn" ? config.cidReplacement.cdnTLSMaxVersion : "";
            if (tlsVersion && !["TLSv1.2", "TLSv1.3"].includes(tlsVersion)) throw new PreviewUnavailable("invalid_cdn_tls_version");
            const tlsOptions: Pick<ConnectionOptions, "maxVersion"> = tlsVersion ? { maxVersion: tlsVersion } : {};
            const cdnProxy =
                kind === "cdn" && attempt > 1
                    ? this.proxyAgent(config.cidReplacement.cdnFallbackProxyURL, "invalid_bilibili_cdn_proxy", tlsOptions)
                    : null;
            const freshAgent = kind === "cdn" ? (cdnProxy ?? new Agent({ keepAlive: false, ...tlsOptions })) : null;
            let received = 0;
            const target = new URL(url);
            const context = {
                kind,
                tlsVersion,
                host: target.hostname,
                path: target.pathname,
                attempt,
                route: cdnProxy ? "cdn-fallback-proxy" : kind === "api" && this.apiProxyAgent ? "api-proxy" : "direct",
            };
            try {
                const response = await axios.get<ArrayBuffer>(url, {
                    httpVersion: 1,
                    responseType: "arraybuffer",
                    maxContentLength: allowance,
                    maxRedirects: 0,
                    timeout: 10000,
                    signal,
                    ...(kind === "api" && this.apiProxyAgent ? { httpsAgent: this.apiProxyAgent, proxy: false as const } : {}),
                    ...(freshAgent ? { httpsAgent: freshAgent, ...(cdnProxy ? { proxy: false as const } : {}) } : {}),
                    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.bilibili.com/" },
                    onDownloadProgress: (progress) => {
                        received = progress.loaded;
                    },
                });
                const data = Buffer.from(response.data);
                if (data.length > allowance) throw new PreviewUnavailable("preview_byte_budget_exceeded");
                this.downloadedBytes += data.length;
                this.reservedBytes -= allowance - data.length;
                if (attempt > 1)
                    Logger.warn("CID upstream request recovered", {
                        ...context,
                        durationMs: Date.now() - started,
                        bytes: data.length,
                    });
                return data;
            } catch (error) {
                const failure = axios.isAxiosError(error) ? error : undefined;
                const status = failure?.response?.status;
                const risk = [401, 403, 412, 429].includes(status);
                const retryable =
                    !risk &&
                    !this.signal.aborted &&
                    (deadline.aborted || TRANSIENT_ERRORS.has(failure?.code) || [500, 502, 503, 504].includes(status));
                Logger.warn("CID upstream request failed", {
                    ...context,
                    status,
                    code: failure?.code,
                    durationMs: Date.now() - started,
                    received,
                    requestDeadline: deadline.aborted,
                    taskDeadline: this.signal.aborted,
                    retrying: retryable && attempt < MAX_ATTEMPTS,
                });
                if (risk) {
                    await coolDownBilibiliRequests(failure.response?.headers?.["retry-after"]);
                    throw new BilibiliRequestBlocked("bilibili_rate_limited");
                }
                if (!retryable || attempt === MAX_ATTEMPTS) {
                    if (deadline.aborted && !this.signal.aborted) throw new PreviewUnavailable("preview_request_timeout");
                    throw error;
                }
                await sleep(700 + Math.floor(Math.random() * 350), undefined, { signal: this.signal });
            } finally {
                freshAgent?.destroy();
            }
        }
    }

    private async api(path: string, params: Record<string, string>): Promise<any> {
        if (!this.apiProxyAgent) this.apiProxyAgent = this.proxyAgent(config.cidReplacement.apiProxyURL, "invalid_bilibili_proxy");
        const bases = this.apiProxyAgent
            ? ["https://api.bilibili.com"]
            : [
                  ...new Set(
                      [config.bilibiliApiURL, config.bilibiliFallbackApiURL].map((b) => b?.trim().replace(/\/+$/, "")).filter(Boolean),
                  ),
              ];
        for (const base of bases) {
            try {
                const body = await this.fetch(`${base}${path}?${new URLSearchParams(params)}`, 512 * 1024, "api");
                const json = JSON.parse(body.toString("utf8"));
                if (RISK_CODES.has(json.code)) {
                    await coolDownBilibiliRequests();
                    throw new BilibiliRequestBlocked("bilibili_rate_limited");
                }
                if (json.code === 0 && json.data) return json.data;
            } catch (error) {
                if (error instanceof BilibiliRequestBlocked) throw error;
                if (this.signal.aborted) break;
            }
        }
        throw new PreviewUnavailable("bilibili_api_unavailable");
    }

    async getVideoPages(videoID: string): Promise<Pick<VideoDetail, "videoId" | "page">> {
        const pages = await this.api("/x/player/pagelist", { bvid: videoID });
        if (
            !Array.isArray(pages) ||
            pages.length === 0 ||
            pages.some(
                (p: any) =>
                    !p ||
                    !Number.isSafeInteger(p.cid) ||
                    p.cid <= 0 ||
                    !Number.isInteger(p.page) ||
                    p.page < 1 ||
                    !Number.isFinite(p.duration) ||
                    p.duration <= 0,
            )
        ) {
            throw new PreviewUnavailable("invalid_video_metadata");
        }
        return {
            videoId: videoID,
            page: pages.map((p: any) => ({ cid: String(p.cid), page: p.page, duration: p.duration, part: p.part ?? "" })),
        };
    }

    async getFingerprint(videoID: string, cid: string, duration: number): Promise<PreviewFingerprint> {
        const d = await this.api("/x/player/videoshot", { bvid: videoID, cid, index: "1" });
        const { img_x_len: cols, img_y_len: rows, img_x_size: width, img_y_size: height } = d;
        if (
            ![cols, rows, width, height].every((v) => Number.isSafeInteger(v) && v > 0) ||
            cols > 20 ||
            rows > 20 ||
            cols * rows * width * height > 20000000 ||
            !Array.isArray(d.image) ||
            !d.image.length ||
            d.image.length > 12
        )
            throw new PreviewUnavailable("invalid_preview_layout");
        let index = d.index;
        if (!Array.isArray(index) || index.length === 0) {
            if (duration >= 65535 || !d.pvdata) throw new PreviewUnavailable("missing_preview_index");
            const binary = await this.fetch(previewUrl(d.pvdata), 8192);
            if (binary.length % 2) throw new PreviewUnavailable("invalid_preview_index");
            index = Array.from({ length: binary.length / 2 }, (_, i) => binary.readUInt16BE(i * 2));
        }
        // The first zero is a sentinel, the second zero labels the first actual thumbnail.
        const times = index.slice(1) as number[];
        if (
            index[0] !== 0 ||
            times[0] !== 0 ||
            times.length < 24 ||
            times.length > 1200 ||
            times.length > cols * rows * d.image.length ||
            times.length <= cols * rows * (d.image.length - 1) ||
            times.some((t, i) => !Number.isInteger(t) || t < 0 || t >= duration || (i > 0 && t <= times[i - 1]))
        ) {
            throw new PreviewUnavailable("invalid_preview_index");
        }
        const imageUrls = d.image.map(previewUrl) as string[];
        if (new Set(imageUrls).size !== imageUrls.length) throw new PreviewUnavailable("duplicate_preview_sheets");
        const frames: PreviewFrame[] = [];
        // Decode one sheet at a time, resize once, then split raw pixels. Avoid N JPEG decodes per sheet.
        for (const url of imageUrls) {
            this.signal.throwIfAborted();
            const bytes = await this.fetch(url, MAX_IMAGE_BYTES);
            const input = sharp(bytes, { limitInputPixels: 20000000, failOn: "warning" }).timeout({ seconds: 5 });
            const metadata = await input.metadata();
            if (
                !["jpeg", "png", "webp"].includes(metadata.format) ||
                (metadata.pages ?? 1) !== 1 ||
                metadata.width !== cols * width ||
                metadata.height !== rows * height
            )
                throw new PreviewUnavailable("invalid_preview_image");
            const { data, info } = await input
                .resize(cols * 16, rows * 9, { fit: "fill", kernel: "lanczos3" })
                .removeAlpha()
                .toColourspace("srgb")
                .raw()
                .toBuffer({ resolveWithObject: true });
            if (info.channels !== 3) throw new PreviewUnavailable("invalid_preview_channels");
            for (let cell = 0; cell < cols * rows && frames.length < times.length; cell++) {
                const pixels = Buffer.alloc(16 * 9 * 3);
                const left = (cell % cols) * 16;
                const top = Math.floor(cell / cols) * 9;
                for (let y = 0; y < 9; y++) {
                    const start = ((top + y) * info.width + left) * 3;
                    data.copy(pixels, y * 16 * 3, start, start + 16 * 3);
                }
                frames.push({ time: times[frames.length], pixels: pixels.toString("base64") });
            }
        }
        return { duration, frames, imageUrls };
    }
}
