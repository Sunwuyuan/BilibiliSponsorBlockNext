import { Request, Response } from "express";
import {
    acceptMirrorReport,
    getPublicMirrorStatus,
    MirrorReportError,
} from "../service/mirrorStatus";

interface RawBodyRequest extends Request {
    rawBody?: Buffer;
}

export async function postMirrorReport(req: RawBodyRequest, res: Response): Promise<Response> {
    try {
        if (!req.rawBody) throw new MirrorReportError(400, "missing_raw_body");
        const result = await acceptMirrorReport(
            req.header("X-Mirror-ID") ?? "",
            req.header("X-Mirror-Timestamp") ?? "",
            req.header("X-Mirror-Sequence") ?? "",
            req.header("X-Mirror-Signature") ?? "",
            req.rawBody,
            req.body
        );
        res.setHeader("Cache-Control", "no-store");
        return res.status(202).send({ acceptedAt: new Date(result.acceptedAt).toISOString() });
    } catch (error) {
        if (error instanceof MirrorReportError) {
            return res.status(error.status).send({ error: error.code });
        }
        throw error;
    }
}

export async function getMirrorStatus(_req: Request, res: Response): Promise<Response> {
    try {
        const status = await getPublicMirrorStatus();
        res.setHeader("Cache-Control", "public, max-age=15, s-maxage=15");
        return res.send(status);
    } catch (error) {
        if (error instanceof MirrorReportError) {
            return res.status(error.status).send({ error: error.code });
        }
        throw error;
    }
}
