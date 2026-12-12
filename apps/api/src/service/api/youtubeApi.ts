import axios from "axios";
import { config } from "../../config";
import { VideoDuration } from "../../types/segments.model";
import { APIVideoData, APIVideoInfo } from "../../types/youtubeApi.model";
import DiskCache from "../redis/diskCache";
import { parseISODurationToVideoDuration } from "../../utils/durationUtil";
import { Logger } from "../../utils/logger";

export class YouTubeAPI {
    static async listVideos(videoID: string, ignoreCache = false): Promise<APIVideoInfo> {
        if (!videoID || videoID.length !== 11 || videoID.includes(".")) {
            return { err: "Invalid video ID" };
        }

        const cacheKey = `yt.newleaf.video.${videoID}`;
        if (!ignoreCache) {
            try {
                const data = await DiskCache.get(cacheKey);

                if (data) {
                    Logger.debug(`YouTube API: cache used for video information: ${videoID}`);
                    return { err: null, data: data as APIVideoData };
                }
            } catch (err) {
                return { err: err as string | boolean, data: null };
            }
        }

        if (!config.newLeafURLs || config.newLeafURLs.length <= 0) return { err: "NewLeaf URL not found", data: null };

        try {
            const result = await axios.get(
                `${config.newLeafURLs[Math.floor(Math.random() * config.newLeafURLs.length)]}/api/v1/videos/${videoID}`,
                {
                    timeout: 3500,
                },
            );

            if (result.status === 200) {
                const data = result.data;
                if (data.error) {
                    Logger.warn(`NewLeaf API Error for ${videoID}: ${data.error}`);
                    return { err: data.error, data: null };
                }
                const apiResult = data as APIVideoData;
                DiskCache.set(cacheKey, apiResult)
                    .then(() => Logger.debug(`YouTube API: video information cache set for: ${videoID}`))
                    .catch((err: any) => Logger.warn(err));

                return { err: false, data: apiResult };
            } else {
                return { err: result.statusText, data: null };
            }
        } catch (err) {
            return { err: err as string | boolean, data: null };
        }
    }

    static async getYoutubeVideoDuration(videoID: string): Promise<VideoDuration | null> {
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoID)) return null;
        if (config.youtubeDataApiKey) {
            try {
                const { data } = await axios.get("https://www.googleapis.com/youtube/v3/videos", {
                    params: { id: videoID, part: "contentDetails", key: config.youtubeDataApiKey },
                    timeout: 5000,
                });
                const item = data.items?.find((video: { id: string }) => video.id === videoID);
                const duration = parseISODurationToVideoDuration(item?.contentDetails?.duration || "");
                if (duration > 0) return duration;
            } catch {
                Logger.warn(`YouTube Data API unavailable for ${videoID}`);
            }
        }
        try {
            const url = `https://www.youtube.com/watch?v=${videoID}`;
            const { data } = await axios.get<string>(url, { timeout: 8000, responseType: "text", maxContentLength: 8 * 1024 * 1024 });
            const head = data.split("</head>", 1)[0];
            if (head.match(/<link rel="canonical" href="([^"]+)"/i)?.[1] !== url) return null;
            const iso = head.match(/<meta itemprop="duration" content="([^"]+)"/i)?.[1];
            const duration = parseISODurationToVideoDuration(iso || "");
            return duration > 0 ? duration : null;
        } catch {
            Logger.warn(`YouTube watch metadata unavailable for ${videoID}`);
            return null;
        }
    }
}

export const getMaxResThumbnail = (videoID: string): string =>
    `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${videoID}&redirectUrl=https://i.ytimg.com/vi/${videoID}/maxresdefault.jpg`;
