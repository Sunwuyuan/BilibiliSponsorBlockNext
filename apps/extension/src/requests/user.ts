import Config from "../config";
import { getHash } from "../utils/hash";
import { asyncRequestToServer } from "./requests";
import { FetchResponse } from "./type/requestType";

export async function currentPublicUserID(): Promise<string> {
    await Config.ready;
    if (Config.local?.signingAccount?.user) {
        return Config.local.signingAccount.user;
    }
    if (Config.config.userID) {
        return getHash(Config.config.userID);
    }
    return "";
}

export async function setUsername(inputUserName: string): Promise<FetchResponse> {
    const response = asyncRequestToServer(
        "POST",
        "/api/setUsername?userID=" + Config.config.userID + "&username=" + encodeURIComponent(inputUserName),
    );

    getUserInfo("", true);

    return response;
}

export async function getUserInfo(userID: string, ignoreServerCache: boolean = false): Promise<FetchResponse> {
    if (!userID) {
        userID = await currentPublicUserID();
    }
    return asyncRequestToServer(
        "GET",
        "/api/userInfo",
        {
            publicUserID: userID,
            values: ["userName", "viewCount", "minutesSaved", "vip", "permissions", "segmentCount"],
        },
        ignoreServerCache,
    );
}
