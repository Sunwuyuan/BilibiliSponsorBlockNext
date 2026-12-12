import { randomUUID } from "crypto";
import { config } from "../../config";
import { Logger } from "../../utils/logger";
import redis from "./redis";

const defaultTimeout = 20000;

export type AcquiredLock =
    | {
          status: false;
      }
    | {
          status: true;
          unlock: () => void;
      };

export async function acquireLock(key: string, timeout = defaultTimeout): Promise<AcquiredLock> {
    if (!config.redis?.enabled) {
        return {
            status: true,
            unlock: () => void 0,
        };
    }

    try {
        const token = randomUUID();
        const result = await redis.set(key, token, {
            PX: timeout,
            NX: true,
        });

        if (result) {
            return {
                status: true,
                unlock: () =>
                    void redis
                        .sendCommand([
                            "EVAL",
                            'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end',
                            "1",
                            key,
                            token,
                        ])
                        .catch((err) => Logger.error(err)),
            };
        } else {
            return {
                status: false,
            };
        }
    } catch (e) {
        Logger.error(e as string);

        // Fallback to allowing
        return {
            status: true,
            unlock: () => void 0,
        };
    }

    return {
        status: false,
    };
}

export function forceUnLock(key: string): Promise<void> {
    if (!config.redis?.enabled) {
        return;
    }

    try {
        redis.del(key).catch((err) => Logger.error(err));
    } catch (e) {
        Logger.error(e as string);
    }
}
