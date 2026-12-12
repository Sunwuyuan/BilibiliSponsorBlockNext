import { Request, Response } from "express";
import { searchSegments } from "../service/segment/segmentSearch";
import { ActionType, Category, VideoID, SortableFields } from "../types/segments.model";
import { getService } from "../utils/getService";
import { parseActionTypes, parseCategories } from "../utils/parseParams";
import { isCategoryEnabled } from "../config/categories";
import { hasUnknownFields } from "../utils/validateRequestFields";

const maxSegmentsPerPage = 100;
const defaultSegmentsPerPage = 10;

function getSortField<T extends string>(...value: T[]): SortableFields {
    const fieldByName = Object.values(SortableFields).reduce(
        (acc, fieldName) => {
            acc[fieldName.toLowerCase()] = fieldName;

            return acc;
        },
        {} as Record<string, SortableFields>,
    );

    for (const name of value) {
        if (name?.trim()?.toLowerCase() in fieldByName) {
            return fieldByName[name.trim().toLowerCase()];
        }
    }

    return SortableFields.timeSubmitted;
}

function getLimit<T extends string>(value: T): number {
    const limit = Number(value);
    if (Number.isInteger(limit) && limit >= 1 && limit <= maxSegmentsPerPage) {
        return limit;
    }

    return defaultSegmentsPerPage;
}

function getPage<T extends string>(value: T): number {
    const page = Number(value);
    if (Number.isInteger(page) && page >= 0) {
        return page;
    }

    return 0;
}

/**
 *
 * Returns what would be sent to the client.
 * Will respond with errors if required. Returns false if it errors.
 *
 * @param req
 * @param res
 *
 * @returns
 */
async function handleGetSegments(req: Request, res: Response) {
    const allowedFields = [
        "videoID",
        "category",
        "categories",
        "actionType",
        "actionTypes",
        "service",
        "page",
        "limit",
        "sortBy",
        "sortDir",
        "minVotes",
        "maxVotes",
        "minViews",
        "maxViews",
        "locked",
        "hidden",
        "ignored",
    ];
    if (hasUnknownFields(req.query, allowedFields) || hasUnknownFields(req.body, allowedFields)) {
        res.status(400).send("Unknown parameter provided.");
        return false;
    }
    if (
        (req.query.category !== undefined && req.query.categories !== undefined) ||
        (req.query.actionType !== undefined && req.query.actionTypes !== undefined)
    ) {
        res.status(400).send("Conflicting parameters provided.");
        return false;
    }

    const videoID = req.query.videoID as VideoID;
    if (!videoID) {
        res.status(400).send("videoID not specified");
        return false;
    }
    // Default to sponsor
    const categories: Category[] = parseCategories(req, []);
    if (!Array.isArray(categories)) {
        res.status(400).send("Categories parameter does not match format requirements.");
        return false;
    }
    if (!categories.every(isCategoryEnabled)) {
        res.status(400).send("Unknown category provided.");
        return false;
    }

    const actionTypes: ActionType[] = parseActionTypes(req, [ActionType.Skip]);
    if (!Array.isArray(actionTypes)) {
        res.status(400).send("actionTypes parameter does not match format requirements.");
        return false;
    }
    if (!actionTypes.every((actionType) => Object.values(ActionType).includes(actionType))) {
        res.status(400).send("Unknown actionType provided.");
        return false;
    }

    const service = getService(req.query.service, req.body.service);

    const page: number = getPage(req.query.page ?? req.body.page);
    const limit: number = getLimit(req.query.limit ?? req.body.limit);
    const sortBy: SortableFields = getSortField(req.query.sortBy, req.body.sortBy);
    const sortDir: string = req.query.sortDir ?? req.body.sortDir ?? "asc";

    const minVotes: number = req.query.minVotes ?? req.body.minVotes ?? -3;
    const maxVotes: number = req.query.maxVotes ?? req.body.maxVotes ?? Infinity;

    const minViews: number = req.query.minViews ?? req.body.minViews ?? -1;
    const maxViews: number = req.query.maxViews ?? req.body.maxViews ?? Infinity;

    const locked: boolean = (req.query.locked ?? req.body.locked ?? "") !== "false";
    const hidden: boolean = (req.query.hidden ?? req.body.hidden ?? "") !== "false";
    const ignored: boolean = (req.query.ignored ?? req.body.ignored ?? "") !== "false";

    const result = await searchSegments({
        videoID,
        service,
        page,
        limit,
        sortBy,
        sortDir,
        minVotes,
        maxVotes,
        minViews,
        maxViews,
        locked,
        hidden,
        ignored,
        categories,
        actionTypes,
    });

    if (!result) {
        res.sendStatus(404);
        return false;
    }
    return result;
}

async function endpoint(req: Request, res: Response): Promise<Response> {
    try {
        const segmentResponse = await handleGetSegments(req, res);
        // If false, res.send has already been called
        if (segmentResponse) {
            //send result
            return res.send(segmentResponse);
        }
    } catch (err) {
        /* istanbul ignore next */
        if (err instanceof SyntaxError) {
            return res.status(400).send("Invalid array in parameters");
        } else return res.sendStatus(500);
    }
}

export { endpoint };
