import { Request } from "express";
import { ActionType, Category, Service } from "../types/segments.model";
import { getService } from "./getService";

import { getCategoryNames, isCategoryEnabled } from "../config/categories";
import { parseActionTypes, parseCategories } from "./parseParams";

const errorMessage = (parameter: string) => `${parameter} parameter does not match format requirements.`;

export function parseSkipSegments(req: Request): {
    categories: Category[];
    actionTypes: ActionType[];
    service: Service;
    errors: string[];
} {
    const categories: Category[] = parseCategories(req, getCategoryNames(), true);
    const actionTypes: ActionType[] = parseActionTypes(req, Object.values(ActionType), true);
    const service: Service = getService(req.query.service, req.body.services);
    const categoriesSpecified = req.query.category !== undefined || req.query.categories !== undefined;
    const actionTypesSpecified = req.query.actionType !== undefined || req.query.actionTypes !== undefined;
    const errors: string[] = [];
    if (req.query.category !== undefined && req.query.categories !== undefined) errors.push("Conflicting category parameters.");
    if (req.query.actionType !== undefined && req.query.actionTypes !== undefined) errors.push("Conflicting actionType parameters.");
    if (!Array.isArray(categories)) errors.push(errorMessage("categories"));
    else if (categoriesSpecified && categories.length === 0) errors.push("No valid categories provided.");
    else if (categoriesSpecified && !categories.every(isCategoryEnabled)) errors.push("Unknown category provided.");

    if (!Array.isArray(actionTypes)) errors.push(errorMessage("actionTypes"));
    else if (actionTypes.length === 0) errors.push("No valid actionTypes provided.");
    else if (actionTypesSpecified && !actionTypes.every((actionType) => Object.values(ActionType).includes(actionType)))
        errors.push("Unknown actionType provided.");
    // finished parsing
    return {
        categories,
        actionTypes,
        service,
        errors,
    };
}
