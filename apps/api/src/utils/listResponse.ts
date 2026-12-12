import { Request, Response } from "express";

/** Keep the original JSON array for extension clients that do not request a page. */
export function sendList<T>(req: Request, res: Response, rows: T[]): Response {
    if (req.query.page === undefined && req.query.pageSize === undefined) return res.json(rows);
    const pageText = req.query.page ?? "1";
    const sizeText = req.query.pageSize ?? "25";
    if (
        typeof pageText !== "string" ||
        !/^[1-9][0-9]{0,8}$/.test(pageText) ||
        typeof sizeText !== "string" ||
        !/^[1-9][0-9]{0,2}$/.test(sizeText) ||
        Number(sizeText) > 100
    ) {
        return res.status(400).send("Invalid pagination parameters.");
    }
    const page = Number(pageText),
        pageSize = Number(sizeText);
    const start = (page - 1) * pageSize;
    // A validator for the whole collection cannot validate an individual page.
    res.removeHeader("ETag");
    return res.json({
        items: rows.slice(start, start + pageSize),
        pagination: { page, pageSize, total: rows.length, pages: Math.ceil(rows.length / pageSize) },
    });
}
