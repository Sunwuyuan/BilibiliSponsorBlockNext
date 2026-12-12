import { NextFunction, Request, Response } from "express";
import { VideoID, VideoIDHash, Service } from "../types/segments.model";
import { QueryCacher } from "../utils/queryCacher";
import { skipSegmentsHashKey, videoLabelsHashKey, videoLabelsKey } from "../service/redis/redisKeys";
import { getHash } from "../utils/HashCacheUtil";
import { getCategoryConfigSignature } from "../config/categories";

type hashType = "skipSegments" | "skipSegmentsHash" | "videoLabel" | "videoLabelHash";
type ETag = `"${hashType};${VideoIDHash};${Service};${number};${string}"`;
type hashKey = string | VideoID | VideoIDHash;

export function cacheMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (req.query.page !== undefined || req.query.pageSize !== undefined) return next();
    // These routes do not use the segment ETag format; never short-circuit them with another route's ETag.
    if (req.path.startsWith("/api/federation/")) return next();
    if (/^\/api\/(cidReplacement|contributionStats|communityStats)\/?$/i.test(req.path)) return next();
    const reqEtag = req.get("If-None-Match") as string;
    // if weak etag, do not handle
    if (!reqEtag || reqEtag.startsWith("W/")) return next();
    // split into components
    const [hashType, hashKey, service, lastModified, categorySignature] = reqEtag.replace(/^"|"$/g, "").split(";");
    if (!hashKey || !service || !lastModified || categorySignature !== getCategoryConfigSignature()) return next();
    // fetch last-modified
    getLastModified(hashType as hashType, hashKey as VideoIDHash, service as Service)
        // A failed cache lookup cannot establish a 304; continue the normal query.
        .catch(() => null)
        .then((redisLastModified) => {
            if (redisLastModified && redisLastModified.getTime() === Number(lastModified)) {
                // match cache, generate etag
                const etag = `"${hashType};${hashKey};${service};${redisLastModified.getTime()};${categorySignature}"` as ETag;
                res.status(304).set("etag", etag).send();
            } else next();
        })
        .catch(next);
}

function getLastModified(hashType: hashType, hashKey: hashKey, service: Service): Promise<Date | null> {
    let redisKey: string | null;
    if (hashType === "skipSegments") {
        const hashPrefix = getHash(hashKey as VideoID, 1).substring(0, 4) as VideoIDHash;
        redisKey = skipSegmentsHashKey(hashPrefix, service);
    } else if (hashType === "skipSegmentsHash") redisKey = skipSegmentsHashKey(hashKey as VideoIDHash, service);
    else if (hashType === "videoLabel") redisKey = videoLabelsKey(hashKey as VideoID, service);
    else if (hashType === "videoLabelHash") {
        redisKey =
            (hashKey as VideoIDHash).length === 4
                ? videoLabelsHashKey(hashKey as VideoIDHash, service)
                : skipSegmentsHashKey(hashKey as VideoIDHash, service);
    } else return Promise.reject();
    return QueryCacher.getKeyLastModified(redisKey);
}

export async function getEtag(hashType: hashType, hashKey: hashKey, service: Service): Promise<ETag> {
    const lastModified = await getLastModified(hashType, hashKey, service);
    return `"${hashType};${hashKey};${service};${(lastModified ?? new Date()).getTime()};${getCategoryConfigSignature()}"` as ETag;
}

/* example usage
import { getEtag } from "../middleware/etag";
await getEtag(hashType, hashPrefix, service)
    .then(etag => res.set("ETag", etag))
    .catch(() => null);
*/
