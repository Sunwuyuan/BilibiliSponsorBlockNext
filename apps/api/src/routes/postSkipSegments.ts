import { Request, Response } from "express";
import { submitSegments } from "../service/segment/segmentSubmission";
import { parseSubmissionInput } from "../service/segment/submitSegmentInput";
import { getIP } from "../utils/getIP";
import { Logger } from "../utils/logger";

export async function postSkipSegments(req: Request, res: Response): Promise<Response> {
    const parsed = parseSubmissionInput(req, res.locals.federationUser);
    if (!parsed.input) return res.status(parsed.status).send(parsed.message);

    try {
        const result = await submitSegments(parsed.input, getIP(req));
        const response = res.status(result.status);
        if (result.message) return response.send(result.message);
        if (result.json !== undefined) return response.json(result.json);
        return response.send();
    } catch (error) {
        Logger.error(error as string);
        return res.sendStatus(500);
    }
}
