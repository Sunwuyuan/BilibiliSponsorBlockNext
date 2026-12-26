import Config from "../../config";
import type { NewVideoID } from "../../types";
import { getVideoIDHash } from "../../utils/hash";
import { parseBvidAndCidFromVideoId } from "../../utils/videoIdUtils";
import { segmentsCache, videoLabelCache } from "./backgroundCache";
import { generateUserID } from "../../utils/setup";
import { callAPI } from "../background-request-proxy";

async function invalidateVoteCaches(videoID: NewVideoID) {
    const { bvId } = parseBvidAndCidFromVideoId(videoID);
    if (!bvId) return;
    const prefix = (await getVideoIDHash(bvId)).slice(0, 4);
    await Promise.all([segmentsCache.delete(prefix), videoLabelCache.delete(prefix)]);
}

export async function submitVote(type: number | null, UUID: string, category?: string, videoID?: NewVideoID) {
    await Config.ready;
    let userID = Config.config.userID;

    if (!Config.local?.signingAccount && (userID == undefined || userID === "undefined")) {
        //generate one
        userID = generateUserID();
        Config.config.userID = userID;
    }

    const params = new URLSearchParams({ UUID });
    if (userID) params.set("userID", userID);
    if (type != null) params.set("type", String(type));
    else if (category) params.set("category", category);

    try {
        const response = await callAPI("POST", `/api/voteOnSponsorTime?${params}`);

        if (response.ok) {
            if (videoID) await invalidateVoteCaches(videoID).catch(() => undefined);
            return {
                successType: 1,
                responseText: response.responseText,
            };
        } else if (response.status == 405) {
            //duplicate vote
            return {
                successType: 0,
                statusCode: response.status,
                responseText: response.responseText,
            };
        } else {
            //error while connect
            return {
                successType: -1,
                statusCode: response.status,
                responseText: response.responseText,
            };
        }
    } catch (e) {
        console.error(e);
        return {
            successType: -1,
            statusCode: -1,
            responseText: "",
        };
    }
}
