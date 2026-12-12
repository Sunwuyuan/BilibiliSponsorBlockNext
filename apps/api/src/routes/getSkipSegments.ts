import { sendList } from "../utils/listResponse";
import { Request, Response } from "express";
import { getEtag } from "../middleware/etag";
import { setPrivateSegmentCacheHeaders, setSegmentCacheHeaders } from "../service/cloudflareCache";
import { querySegmentsByHash, SegmentQuerySpec } from "../service/segment/segmentQuery";
import { validateCid } from "../service/validate/validator";
import { VideoID, VideoIDHash } from "../types/segments.model";
import { getHash } from "../utils/HashCacheUtil";
import { getIP } from "../utils/getIP";
import { hashPrefixTester } from "../utils/hashPrefixTester";
import { Logger } from "../utils/logger";
import { parseSkipSegments } from "../utils/parseSkipSegments";
import { hasUnknownFields } from "../utils/validateRequestFields";

const commonQueryFields = [
    "page", "pageSize",
    "category",
    "categories",
    "actionType",
    "actionTypes",
    "service",
] as const;

function parseQuerySpec(req: Request, res: Response, cid?: string): SegmentQuerySpec | null {
    const parseResult = parseSkipSegments(req);
    if (parseResult.errors.length > 0) {
        res.status(400).send(parseResult.errors);
        return null;
    }

    return {
        categories: parseResult.categories,
        actionTypes: parseResult.actionTypes,
        service: parseResult.service,
        cid,
    };
}

function sendQueryError(res: Response, error: unknown): Response {
    Logger.error(`skip segments query error: ${error}`);
    return res.sendStatus(500);
}

export async function getSkipSegments(req: Request, res: Response): Promise<Response> {
    if (hasUnknownFields(req.query, ["videoID", "cid", ...commonQueryFields])) {
        return res.status(400).send("Unknown query parameter.");
    }

    const videoID = req.query.videoID as VideoID;
    const cid = req.query.cid as string;
    if (!videoID) {
        return res.status(400).send("videoID not specified");
    }
    if (req.query.cid !== undefined && (!cid || !validateCid(cid).pass)) {
        return res.status(400).send("cid parameter does not match format requirements.");
    }

    const spec = parseQuerySpec(req, res, cid);
    if (!spec) return;

    const hashedVideoID = getHash(videoID, 1).substring(0, 4) as VideoIDHash;
    let queryResult;
    try {
        queryResult = await querySegmentsByHash(hashedVideoID, spec, getIP(req));
    } catch (error) {
        return sendQueryError(res, error);
    }

    const segments = queryResult.videos[videoID]?.segments;
    if (!segments?.length) {
        return sendList(req, res, []);
    }

    await getEtag("skipSegments", videoID, spec.service)
        .then((etag) => res.set("ETag", etag))
        .catch((): any => null);
    return sendList(req, res, segments);
}

export async function getSkipSegmentsByHash(req: Request, res: Response): Promise<Response> {
    if (hasUnknownFields(req.query, commonQueryFields)) {
        return res.status(400).send("Unknown query parameter.");
    }

    let hashPrefix = req.params.prefix as VideoIDHash;
    if (!req.params.prefix || !hashPrefixTester(req.params.prefix)) {
        return res.status(400).send("Hash prefix does not match format requirements.");
    }
    hashPrefix = hashPrefix.toLowerCase() as VideoIDHash;

    const spec = parseQuerySpec(req, res);
    if (!spec) return;

    let queryResult;
    try {
        queryResult = await querySegmentsByHash(hashPrefix, spec, getIP(req));
    } catch (error) {
        return sendQueryError(res, error);
    }

    if (queryResult.containsShadowHiddenSegments) {
        setPrivateSegmentCacheHeaders(res);
    } else {
        await getEtag("skipSegmentsHash", hashPrefix, spec.service)
            .then((etag) => res.set("ETag", etag))
            .catch((): any => null);
        setSegmentCacheHeaders(res, hashPrefix);
    }

    const output = Object.entries(queryResult.videos).map(([videoID, data]) => ({
        videoID,
        segments: data.segments,
    }));
    return sendList(req, res, output);
}
