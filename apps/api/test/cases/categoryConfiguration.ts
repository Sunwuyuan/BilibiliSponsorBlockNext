import assert from "assert";
import sinon from "sinon";
import { Request } from "express";
import { config } from "../../src/config";
import { getCategoryNames, isCategoryEnabled, supportsCategoryAction } from "../../src/config/categories";
import { resolveCategories } from "../../src/config/categoryDefinitions";
import { validateSegmentRules } from "../../src/service/segment/submissionValidation";
import { ActionType, Category } from "../../src/types/segments.model";
import { parseSkipSegments } from "../../src/utils/parseSkipSegments";
import { filterInvalidCategoryActionType } from "../../src/utils/parseParams";

describe("category configuration", () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    it("derives built-in actions, sources and category-specific rules from one definition", () => {
        const categories = resolveCategories({});
        assert.deepStrictEqual(categories.jumpscare.actions, [ActionType.Mute]);
        assert.strictEqual(categories.jumpscare.enabled, true);
        assert.strictEqual(categories.jumpscare.sponsorBlock, false);
        assert.strictEqual(categories.padding.excludeFromCoverage, true);
        assert.strictEqual(categories.sponsor.minimumSkipDuration, 1);
        assert.ok(categories.sponsor.fullVideoPriority < categories.exclusive_access.fullVideoPriority);
        assert.ok(categories.exclusive_access.fullVideoPriority < categories.selfpromo.fullVideoPriority);
    });

    it("preserves a legacy whitelist and custom action definitions", () => {
        const categories = resolveCategories({
            categoryList: ["sponsor", "legacy_warning"],
            categorySupport: { sponsor: ["mute"], legacy_warning: ["mute"] },
        });
        assert.deepStrictEqual(categories.sponsor.actions, [ActionType.Mute]);
        assert.strictEqual(categories.legacy_warning.enabled, true);
        assert.strictEqual(categories.legacy_warning.sponsorBlock, false);
        assert.strictEqual(categories.jumpscare.enabled, false);
        assert.strictEqual(categories.intro.enabled, false);
    });

    it("applies explicit new settings after legacy settings and replaces action arrays", () => {
        const categories = resolveCategories({
            categoryList: [],
            categorySupport: { sponsor: ["skip", "mute"] },
            categories: { sponsor: { enabled: true, actions: ["mute"] }, custom_warning: { enabled: true, actions: ["mute"] } },
        });
        assert.deepStrictEqual(categories.sponsor.actions, [ActionType.Mute]);
        assert.strictEqual(categories.sponsor.enabled, true);
        assert.strictEqual(categories.custom_warning.enabled, true);
        assert.strictEqual(categories.custom_warning.sponsorBlock, false);
        assert.strictEqual(categories.jumpscare.enabled, false);
    });

    it("does not share mutable action arrays between resolved configurations", () => {
        const first = resolveCategories({});
        (first.sponsor.actions as ActionType[]).pop();
        first.jumpscare.enabled = false;
        const second = resolveCategories({});
        assert.ok(second.sponsor.actions.includes(ActionType.Full));
        assert.strictEqual(second.jumpscare.enabled, true);
    });

    for (const [input, message] of [
        [{ categories: [] }, /categories must be an object/],
        [{ categories: { "bad'name": { actions: ["mute"] } } }, /Invalid category name/],
        [{ categories: { custom: {} } }, /actions is required/],
        [{ categories: { sponsor: { actions: ["explode"] } } }, /supported action types/],
        [{ categories: { sponsor: { actions: "mute" } } }, /supported action types/],
        [{ categories: { sponsor: { enabled: "false" } } }, /must be a boolean/],
        [{ categories: { sponsor: { minimumSkipDuration: -1 } } }, /non-negative number/],
        [{ categories: { sponsor: { fullVideoPriority: Infinity } } }, /non-negative number/],
        [{ categories: { sponsor: { action: ["mute"] } } }, /Unknown category setting/],
        [{ categoryList: ["undefined_category"] }, /undefined category/],
        [{ categoryList: "sponsor" }, /array of category names/],
        [{ categorySupport: { sponsor: ["explode"] } }, /supported action types/],
    ] as const) {
        it(`rejects invalid configuration: ${JSON.stringify(input)}`, () => {
            assert.throws(() => resolveCategories(input), message);
        });
    }

    it("uses the same enabled categories for default queries, explicit queries and lock filtering", () => {
        sandbox.stub(config, "categories").value(
            resolveCategories({
                categoryList: ["sponsor"],
                categories: { custom_warning: { enabled: true, actions: ["mute"] } },
            }),
        );
        const request = { query: {}, body: {} } as Request;
        const parsed = parseSkipSegments(request);
        assert.deepStrictEqual(parsed.errors, []);
        assert.deepStrictEqual(parsed.categories, ["sponsor", "custom_warning"]);
        assert.deepStrictEqual(getCategoryNames(), parsed.categories);
        assert.ok(getCategoryNames(true).includes("jumpscare" as Category));
        assert.strictEqual(isCategoryEnabled("constructor"), false);
        assert.strictEqual(isCategoryEnabled("__proto__"), false);
        assert.strictEqual(supportsCategoryAction("custom_warning", ActionType.Skip), false);
        assert.strictEqual(supportsCategoryAction("custom_warning", ActionType.Mute), true);
        assert.deepStrictEqual(filterInvalidCategoryActionType(["custom_warning", "jumpscare"] as Category[], [ActionType.Mute]), [
            "custom_warning",
        ]);
        request.query.categories = '["jumpscare"]';
        assert.deepStrictEqual(parseSkipSegments(request).errors, ["Unknown category provided."]);
    });

    it("applies configured duration rules while preserving the VIP exception", () => {
        sandbox.stub(config, "categories").value(
            resolveCategories({
                categories: { custom_warning: { actions: ["skip"], minimumSkipDuration: 2 } },
            }),
        );
        const segment = { category: "custom_warning" as Category, actionType: ActionType.Skip, segment: ["1", "2"] };
        assert.strictEqual(validateSegmentRules(segment, 100, false, false).errorCode, 400);
        assert.strictEqual(validateSegmentRules(segment, 100, true, false).pass, true);
        segment.segment = ["1", "3"];
        assert.strictEqual(validateSegmentRules(segment, 100, false, false).pass, true);
    });

    it("allows default queries when all categories are disabled but rejects an explicit empty list", () => {
        sandbox.stub(config, "categories").value(resolveCategories({ categoryList: [] }));
        const request = { query: {}, body: {} } as Request;
        assert.deepStrictEqual(parseSkipSegments(request).categories, []);
        assert.deepStrictEqual(parseSkipSegments(request).errors, []);
        request.query.categories = "[]";
        assert.deepStrictEqual(parseSkipSegments(request).errors, ["No valid categories provided."]);
    });
});
