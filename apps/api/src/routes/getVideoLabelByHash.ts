import { sendList } from "../utils/listResponse";
import { Request, Response } from "express";
import { getEtag } from "../middleware/etag";
import { queryVideoLabelsByHash } from "../service/segment/videoLabels";
import { Service, VideoIDHash } from "../types/segments.model";
import { getService } from "../utils/getService";
import { hashPrefixTester } from "../utils/hashPrefixTester";
import { setSegmentCacheHeaders } from "../service/cloudflareCache";

export async function getVideoLabelsByHash(req: Request, res: Response): Promise<Response> {
    let hashPrefix = req.params.prefix as VideoIDHash;
    if (!req.params.prefix || !hashPrefixTester(req.params.prefix)) {
        return res.status(400).send("Hash prefix does not match format requirements."); // Exit early on faulty prefix
    }
    hashPrefix = hashPrefix.toLowerCase() as VideoIDHash;

    const service: Service = getService(req.query.service, req.body.service);

    // Get all video id's that match hash prefix
    let segments;
    try {
        segments = await queryVideoLabelsByHash(hashPrefix, service);
    } catch {
        return res.sendStatus(500);
    }

    const output = Object.entries(segments).map(([videoID, data]) => ({
        videoID,
        segments: data.segments,
    }));
    await getEtag("videoLabelHash", hashPrefix, service)
        .then((etag) => res.set("ETag", etag))
        .catch(/* istanbul ignore next */ (): any => null);
    setSegmentCacheHeaders(res, hashPrefix);
    return sendList(req, res, output);
}
