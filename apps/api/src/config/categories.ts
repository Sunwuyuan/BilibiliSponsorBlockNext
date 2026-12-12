import { config } from "../config";
import { ActionType, Category } from "../types/segments.model";
import { CategoryDefinition } from "./categoryDefinitions";
import { createHash } from "crypto";

export function getCategoryConfigSignature(): string {
    return createHash("sha256").update(JSON.stringify(config.categories)).digest("hex").slice(0, 16);
}

export function getCategoryDefinition(category: string): CategoryDefinition | undefined {
    return Object.prototype.hasOwnProperty.call(config.categories, category) ? config.categories[category] : undefined;
}

export function isCategoryEnabled(category: string): category is Category {
    return getCategoryDefinition(category)?.enabled === true;
}

export function getCategoryNames(includeDisabled = false): Category[] {
    return Object.keys(config.categories).filter((name) => includeDisabled || isCategoryEnabled(name)) as Category[];
}

export function supportsCategoryAction(category: string, action: ActionType): boolean {
    const definition = getCategoryDefinition(category);
    return definition?.enabled === true && definition.actions.includes(action);
}

export function getSponsorBlockCategories(): Category[] {
    return getCategoryNames().filter((name) => config.categories[name].sponsorBlock && config.categories[name].actions.length > 0);
}
