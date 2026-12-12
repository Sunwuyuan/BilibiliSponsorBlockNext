import axios, { AxiosResponse } from "axios";
import { config } from "../../config";
import { BilibiliVideoDetailView, BilibiliVideoDetailViewResponse } from "../../types/bilibiliViewApi.model";
import { Logger } from "../../utils/logger";
import { ApiQueue } from "./ApiRateQueue";

const VIEW_API_PATH = "/x/web-interface/view";
const REQUEST_TIMEOUT_MS = 20000;

export type BilibiliApiRoute = "primary" | "fallback";

export interface BilibiliApiAttemptFailure {
    route: BilibiliApiRoute;
    code?: number;
    message: string;
}

export class BilibiliApiError extends Error {
    readonly videoID: string;
    readonly attempts: BilibiliApiAttemptFailure[];

    constructor(videoID: string, attempts: BilibiliApiAttemptFailure[]) {
        super(`Bilibili View API failed for ${videoID}: ${attempts.map(formatAttemptFailure).join("; ")}`);
        this.name = "BilibiliApiError";
        this.videoID = videoID;
        this.attempts = attempts;
    }
}

export class BilibiliAPI {
    static apiQueue = new ApiQueue(3000, 100);

    static getVideoDetailView(videoID: string): Promise<BilibiliVideoDetailView> {
        return this.apiQueue.callApi(videoID, () => getVideoDetailView(videoID));
    }
}

function formatAttemptFailure(attempt: BilibiliApiAttemptFailure): string {
    const code = attempt.code === undefined ? "" : ` code=${attempt.code}`;
    return `${attempt.route}${code} ${attempt.message}`;
}

async function getVideoDetailView(videoID: string): Promise<BilibiliVideoDetailView> {
    let primaryError: BilibiliApiError;
    try {
        return await requestVideoDetailView(config.bilibiliApiURL, videoID, "primary");
    } catch (error) {
        primaryError = normalizeBilibiliError(error, videoID, "primary");
    }

    const fallbackApiURL = config.bilibiliFallbackApiURL?.trim();
    if (!fallbackApiURL || normalizeBaseURL(fallbackApiURL) === normalizeBaseURL(config.bilibiliApiURL)) {
        throw primaryError;
    }

    Logger.warn("Bilibili primary View API failed, trying fallback", {
        videoID,
        primaryFailure: primaryError.message,
    });

    try {
        return await requestVideoDetailView(fallbackApiURL, videoID, "fallback");
    } catch (error) {
        const fallbackError = normalizeBilibiliError(error, videoID, "fallback");
        throw new BilibiliApiError(videoID, [...primaryError.attempts, ...fallbackError.attempts]);
    }
}

async function requestVideoDetailView(baseURL: string, videoID: string, route: BilibiliApiRoute): Promise<BilibiliVideoDetailView> {
    Logger.info(`Getting video detail from ${route} View API: ${videoID}`);

    let result: AxiosResponse<BilibiliVideoDetailViewResponse>;
    try {
        result = await axios.get<BilibiliVideoDetailViewResponse>(buildApiURL(baseURL, VIEW_API_PATH), {
            params: { bvid: videoID },
            timeout: REQUEST_TIMEOUT_MS,
        });
    } catch (error) {
        throw new BilibiliApiError(videoID, [
            {
                route,
                message: error instanceof Error ? error.message : String(error),
            },
        ]);
    }

    if (result.status === 200 && result.data.code === 0 && result.data.data) {
        return result.data.data;
    }

    throw new BilibiliApiError(videoID, [
        {
            route,
            code: result.data.code,
            message: result.data.message || "response contained no video data",
        },
    ]);
}

function buildApiURL(baseURL: string, path: string): string {
    return `${normalizeBaseURL(baseURL)}${path}`;
}

function normalizeBaseURL(baseURL: string): string {
    return baseURL.trim().replace(/\/+$/, "");
}

function normalizeBilibiliError(error: unknown, videoID: string, route: BilibiliApiRoute): BilibiliApiError {
    if (error instanceof BilibiliApiError) return error;
    return new BilibiliApiError(videoID, [
        {
            route,
            message: error instanceof Error ? error.message : String(error),
        },
    ]);
}
