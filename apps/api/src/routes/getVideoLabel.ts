import { sendList } from "../utils/listResponse";
import { Request, Response } from "express";
import { queryVideoLabelsByVideoID } from "../service/segment/videoLabels";
import { VideoID, VideoLabel } from "../types/segments.model";
import { getService } from "../utils/getService";

async function handleGetLabel(req: Request, res: Response): Promise<VideoLabel[] | false> {
    const videoID = req.query.videoID as VideoID;
    if (!videoID) {
        res.status(400).send("videoID not specified");
        return false;
    }

    const service = getService(req.query.service, req.body.service);
    const segments = await queryVideoLabelsByVideoID(videoID, service);

    return segments;
}

async function endpoint(req: Request, res: Response): Promise<Response> {
    try {
        const segments = await handleGetLabel(req, res);
        if (segments === false) return res;
        return sendList(req, res, segments);
    } catch (err) {
        if (err instanceof SyntaxError) {
            return res.status(400).send("Categories parameter does not match format requirements.");
        } else return res.sendStatus(500);
    }
}

export { endpoint };
