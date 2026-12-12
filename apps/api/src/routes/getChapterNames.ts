import { sendList } from "../utils/listResponse";
import { Request, Response } from "express";
import { db } from "../databases/databases";
import { Postgres } from "../databases/Postgres";

export async function getChapterNames(req: Request, res: Response): Promise<Response> {
    const { channelID, description } = req.query;
    if (
        typeof channelID !== "string" ||
        !channelID ||
        channelID.length > 128 ||
        typeof description !== "string" ||
        !description ||
        description.length > 512
    ) {
        return res.sendStatus(400);
    }
    if (!(db instanceof Postgres)) return res.sendStatus(501);
    const rows = await db.prepare(
        "all",
        `
        SELECT s.description FROM "sponsorTimes" s
        WHERE s."actionType" = 'chapter' AND s.description <> ''
          AND s.hidden = 0 AND s."shadowHidden" = 0 AND (s.locked = 1 OR s.votes >= 0)
          AND EXISTS (SELECT FROM "videoInfo" v WHERE v."channelID" = ?
                      AND v."videoID" = s."videoID" AND v.cid = s.cid)
        GROUP BY s.description
        ORDER BY similarity(s.description, ?) DESC, sum(s.votes) DESC, s.description
        LIMIT 5`,
        [channelID, description],
    );
    return rows.length ? sendList(req, res, rows) : res.status(404).json(rows);
}
