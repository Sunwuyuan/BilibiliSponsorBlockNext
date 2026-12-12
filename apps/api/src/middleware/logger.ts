import { Logger } from "../utils/logger";
import { NextFunction, Request, Response } from "express";
import { randomUUID } from "crypto";
import { config } from "../config";

const requestIDPattern = /^[A-Za-z0-9._-]{8,128}$/;

export function loggerMiddleware(req: Request, res: Response, next: NextFunction): void {
    const incomingRequestID = req.header("x-request-id");
    const requestID = incomingRequestID && requestIDPattern.test(incomingRequestID) ? incomingRequestID : randomUUID();
    const startedAt = process.hrtime.bigint();

    res.setHeader("X-Request-ID", requestID);
    res.once("finish", () => {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        const context = {
            requestID,
            method: req.method,
            path: req.path,
            statusCode: res.statusCode,
            durationMs: Math.round(durationMs * 100) / 100,
        };

        if (res.statusCode >= 500) {
            Logger.error("HTTP request failed", context);
        } else if (durationMs >= config.maxResponseTime) {
            Logger.warn("HTTP request was slow", context);
        }
    });

    next();
}
