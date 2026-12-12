import { Request, Response } from "express";
import { CidReportError, getCidReport, reportCidReplacement } from "../service/cid/cidReplacement";
import { validate as validBvid } from "../service/validate/bilibiliID";
import { VideoID } from "../types/segments.model";
import { Logger } from "../utils/logger";

function parse(input: unknown, allowUserID = false): { videoID: VideoID; oldCid: string; newCid: string } | null {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const p = input as Record<string, unknown>;
    if (
        Object.keys(p).some((k) => !["videoID", "oldCid", "newCid", ...(allowUserID ? ["userID"] : [])].includes(k)) ||
        typeof p.videoID !== "string" ||
        !validBvid(p.videoID)
    )
        return null;
    if (
        ![p.oldCid, p.newCid].every((c) => typeof c === "string" && /^[1-9]\d{0,15}$/.test(c) && Number.isSafeInteger(Number(c))) ||
        p.oldCid === p.newCid
    )
        return null;
    return p as { videoID: VideoID; oldCid: string; newCid: string };
}

export async function postCidReplacement(req: Request, res: Response): Promise<Response> {
    // Verification includes paced upstream requests and can exceed the server's 15s default.
    res.setTimeout(90000);
    res.set("Cache-Control", "no-store");
    const params = parse(req.body, true);
    if (!params || Object.keys(req.query).length) return res.status(400).json({ error: "invalid_cid_report" });
    try {
        const result = await reportCidReplacement(params.videoID, params.oldCid, params.newCid);
        return res.json(result);
    } catch (error) {
        if (error instanceof CidReportError) {
            if (error.statusCode === 429 || error.statusCode === 503) res.set("Retry-After", "10");
            return res.status(error.statusCode).json({ error: error.reason });
        }
        Logger.error(`CID replacement report failed: ${error}`);
        return res.status(500).json({ error: "cid_report_failed" });
    }
}

export async function getCidReplacement(req: Request, res: Response): Promise<Response> {
    res.set("Cache-Control", "no-store");
    const params = parse(req.query);
    if (!params) return res.status(400).json({ error: "invalid_cid_report" });
    const result = await getCidReport(params.videoID, params.oldCid, params.newCid);
    if (!result) return res.status(404).json({ error: "cid_report_not_found" });
    return res.json(result);
}
