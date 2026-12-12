import { ActionType } from "../types/segments.model";

export interface CategoryDefinition {
    actions: readonly ActionType[];
    enabled: boolean;
    sponsorBlock: boolean;
    minimumSkipDuration: number;
    excludeFromCoverage: boolean;
    fullVideoPriority: number;
}

export type CategoryRegistry = Record<string, CategoryDefinition>;
export type CategoryOverrides = Record<string, Partial<CategoryDefinition>>;

// Add built-in categories here. Lists, validation, statistics and upstream
// requests are derived from these definitions after applying config overrides.
export const CATEGORY_DEFINITIONS = {
    sponsor: {
        actions: [ActionType.Skip, ActionType.Mute, ActionType.Full],
        sponsorBlock: true,
        minimumSkipDuration: 1,
        fullVideoPriority: 0,
    },
    selfpromo: { actions: [ActionType.Skip, ActionType.Mute, ActionType.Full], sponsorBlock: true, fullVideoPriority: 2 },
    exclusive_access: { actions: [ActionType.Full], sponsorBlock: true, fullVideoPriority: 1 },
    interaction: { actions: [ActionType.Skip, ActionType.Mute], sponsorBlock: true },
    intro: { actions: [ActionType.Skip, ActionType.Mute], sponsorBlock: true },
    outro: { actions: [ActionType.Skip, ActionType.Mute], sponsorBlock: true },
    preview: { actions: [ActionType.Skip, ActionType.Mute], sponsorBlock: true },
    music_offtopic: { actions: [ActionType.Skip], sponsorBlock: true },
    filler: { actions: [ActionType.Skip, ActionType.Mute], sponsorBlock: true },
    poi_highlight: { actions: [ActionType.Poi], sponsorBlock: true },
    padding: { actions: [ActionType.Skip], excludeFromCoverage: true },
    jumpscare: { actions: [ActionType.Mute] },
} as const satisfies CategoryOverrides;

export type BuiltinCategory = keyof typeof CATEGORY_DEFINITIONS;

interface CategoryConfigInput {
    categories?: unknown;
    categoryList?: unknown;
    categorySupport?: unknown;
}

const categoryDefaults: Omit<CategoryDefinition, "actions"> = {
    enabled: true,
    sponsorBlock: false,
    minimumSkipDuration: 0,
    excludeFromCoverage: false,
    fullVideoPriority: Number.MAX_SAFE_INTEGER,
};

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

function assertObject(value: unknown, path: string): asserts value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${path} must be an object`);
    }
}

function validateName(name: string): void {
    if (!/^[a-z][a-z_-]*$/.test(name)) throw new Error(`Invalid category name: ${name}`);
}

function validateActions(value: unknown, path: string): ActionType[] {
    if (!Array.isArray(value) || value.some((action) => !Object.values(ActionType).includes(action))) {
        throw new Error(`${path} must be an array of supported action types`);
    }
    return [...new Set(value)] as ActionType[];
}

function readOverride(value: unknown, path: string): Partial<CategoryDefinition> {
    assertObject(value, path);
    const allowedFields = ["actions", ...Object.keys(categoryDefaults)];
    for (const key of Object.keys(value)) {
        if (!allowedFields.includes(key)) throw new Error(`Unknown category setting: ${path}.${key}`);
    }
    for (const key of ["enabled", "sponsorBlock", "excludeFromCoverage"]) {
        if (hasOwn(value, key) && typeof value[key] !== "boolean") {
            throw new Error(`${path}.${key} must be a boolean`);
        }
    }
    for (const key of ["minimumSkipDuration", "fullVideoPriority"]) {
        if (hasOwn(value, key) && (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < 0)) {
            throw new Error(`${path}.${key} must be a finite non-negative number`);
        }
    }
    return hasOwn(value, "actions") ? { ...value, actions: validateActions(value.actions, `${path}.actions`) } : value;
}

export function resolveCategories(input: CategoryConfigInput): CategoryRegistry {
    const definitions: CategoryRegistry = Object.fromEntries(
        Object.entries(CATEGORY_DEFINITIONS).map(([name, definition]) => [
            name,
            { ...categoryDefaults, ...definition, actions: [...definition.actions] },
        ]),
    );
    let enabledCategories: Set<string> | undefined;
    if (input.categoryList !== undefined) {
        if (!Array.isArray(input.categoryList) || input.categoryList.some((name) => typeof name !== "string")) {
            throw new Error("categoryList must be an array of category names");
        }
        enabledCategories = new Set(input.categoryList);
        for (const name of enabledCategories) validateName(name);
    }

    // Legacy fields are read once. Runtime consumers use the resolved registry.
    if (input.categorySupport !== undefined) {
        assertObject(input.categorySupport, "categorySupport");
        for (const [name, actions] of Object.entries(input.categorySupport)) {
            validateName(name);
            const base = hasOwn(definitions, name) ? definitions[name] : { ...categoryDefaults, enabled: false };
            definitions[name] = { ...base, actions: validateActions(actions, `categorySupport.${name}`) };
        }
    }
    if (enabledCategories) {
        for (const [name, definition] of Object.entries(definitions)) {
            definition.enabled = enabledCategories.has(name);
        }
    }

    // Explicit fields in the new format take precedence over legacy fields.
    if (input.categories !== undefined) {
        assertObject(input.categories, "categories");
        for (const [name, value] of Object.entries(input.categories)) {
            validateName(name);
            const override = readOverride(value, `categories.${name}`);
            const base = hasOwn(definitions, name)
                ? definitions[name]
                : { ...categoryDefaults, enabled: !enabledCategories || enabledCategories.has(name) };
            if (!("actions" in base) && override.actions === undefined) {
                throw new Error(`categories.${name}.actions is required for a new category`);
            }
            definitions[name] = { ...base, ...override } as CategoryDefinition;
        }
    }
    for (const name of enabledCategories ?? []) {
        if (!hasOwn(definitions, name)) throw new Error(`categoryList contains an undefined category: ${name}`);
    }
    return definitions;
}
