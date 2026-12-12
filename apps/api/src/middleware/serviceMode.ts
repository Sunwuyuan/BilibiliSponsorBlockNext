import { NextFunction, Request, Response } from "express";
import { config } from "../config";
import { getServiceRole, isMirrorMode } from "../utils/serviceMode";

const sideEffectingGetPaths = new Set(["/api/voteOnSponsorTime", "/api/viewedVideoSponsorTime"]);

export function serviceModeMiddleware(req: Request, res: Response, next: NextFunction): void | Response {
    const role = getServiceRole(config.mode);
    res.setHeader("X-BSB-Service-Role", role);

    if (!isMirrorMode(config.mode) || req.method === "OPTIONS") {
        next();
        return;
    }

    if (req.method === "POST" && req.path === "/api/mirror/report" && config.mirrorStatus.collector.enabled) {
        next();
        return;
    }

    if (
        process.env.BSB_FEDERATION_ORIGIN &&
        req.method === "POST" &&
        [
            "/api/federation/announce",
            "/api/federation/auth",
            "/api/federation/link",
            "/api/federation/admin/peers",
            "/api/federation/admin/permissions",
        ].includes(req.path)
    ) {
        next();
        return;
    }
    const safeMethod = req.method === "GET" || req.method === "HEAD";
    if (!safeMethod || sideEffectingGetPaths.has(req.path)) {
        res.setHeader("Allow", "GET, HEAD, OPTIONS");
        return res.status(405).send({
            error: "read_only_mirror",
            message: "This node does not accept writes",
        });
    }

    next();
}
