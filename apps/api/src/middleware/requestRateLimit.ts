import { Request, RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import RedisStore from "rate-limit-redis";
import { config } from "../config";
import redis from "../service/redis/redis";
import { isUserVIP } from "../service/VIPUserService";
import { RateLimitConfig } from "../types/config.model";
import { UserID } from "../types/user.model";
import { getHash } from "../utils/HashCacheUtil";

import { getHashCache } from "../utils/HashCacheUtil";
import { getIP } from "../utils/getIP";
import { Logger } from "../utils/logger";

export function rateLimitMiddleware(limitConfig: RateLimitConfig, getUserID?: (req: Request) => UserID, prefix = "rl:"): RequestHandler {
    try {
        return rateLimit({
            windowMs: limitConfig.windowMs,
            passOnStoreError: limitConfig.passOnStoreError ?? false,
            max: limitConfig.max,
            message: limitConfig.message,
            statusCode: limitConfig.statusCode,
            legacyHeaders: false,
            standardHeaders: false,
            keyGenerator: (req) => {
                return getHash(getIP(req), 1);
            },
            // eslint-disable-next-line @typescript-eslint/no-misused-promises
            handler: async (req, res, next) => {
                if (getUserID === undefined || !(await isUserVIP(res.locals.federationUser || (await getHashCache(getUserID(req)))))) {
                    return res.status(limitConfig.statusCode).send(limitConfig.message);
                } else {
                    return next();
                }
            },
            store: config.redis?.enabled
                ? new RedisStore({
                      prefix,
                      sendCommand: async (...args: string[]) => {
                          try {
                              return await redis.sendCommand(args);
                          } catch (err) {
                              Logger.error(String(err));
                              throw err;
                          }
                      },
                  })
                : null,
        });
    } catch (e) {
        Logger.error(`Rate limit error: ${e}`);
        return (req, res, next) => next();
    }
}
