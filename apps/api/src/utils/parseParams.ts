import { Request } from "express";
import { ActionType, Category } from "../types/segments.model";
import { isCategoryEnabled, supportsCategoryAction } from "../config/categories";

type fn = (req: Request, fallback: any) => any[];

const syntaxErrorWrapper = (fn: fn, req: Request, fallback: any) => {
    try { return fn(req, fallback); }
    catch (e) {
        return undefined;
    }
};

const getQueryList = <T>(req: Request, fallback: T[], param: string, paramPlural: string): string[] | T[] =>
    req.query[paramPlural]
        ? JSON.parse(req.query[paramPlural] as string)
        : req.query[param]
            ? Array.isArray(req.query[param])
                ? req.query[param]
                : [req.query[param]]
            : fallback;

const getCategories = (req: Request, fallback: Category[] ): string[] | Category[] =>
    getQueryList(req, fallback, "category", "categories");

const validateString = (array: any[], strict = false): any[] => {
    if (!Array.isArray(array)) return undefined;
    const validItems = array
        .filter((item: any) => typeof item === "string")
        .filter((item: string) => !/[^a-z|_|-]/.test(item));
    return strict && validItems.length !== array.length ? undefined : validItems;
};

export const filterInvalidCategoryActionType = (categories: Category[], actionTypes: ActionType[]): Category[] =>
    categories.filter((category) => actionTypes.some((action) => supportsCategoryAction(category, action)));

const getActionTypes = (req: Request, fallback: ActionType[]): ActionType[] =>
    req.query.actionTypes
        ? JSON.parse(req.query.actionTypes as string)
        : req.query.actionType
            ? Array.isArray(req.query.actionType)
                ? req.query.actionType
                : [req.query.actionType]
            : fallback;

export const parseCategories = (req: Request, fallback: Category[], strict = false): Category[] => {
    const categories = syntaxErrorWrapper(getCategories, req, fallback);
    return categories ? validateString(categories, strict) : undefined;
};

export const parseActionTypes = (req: Request, fallback: ActionType[], strict = false): ActionType[] => {
    const actionTypes = syntaxErrorWrapper(getActionTypes, req, fallback);
    return actionTypes ? validateString(actionTypes, strict) : undefined;
};

export const validateCategories = (categories: string[]): boolean =>
    categories.every(isCategoryEnabled);
