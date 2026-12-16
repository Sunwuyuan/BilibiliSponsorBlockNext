import assert from "node:assert/strict";
import test from "node:test";
import { normalizeBundleIdentifiers } from "./normalize-safari-project.mjs";

function fixture() {
    const host = "org.bilibilisponsorblock.BilibiliSponsorBlock";
    const extension = "org.bilibilisponsorblock.plugin.Extension";
    const identifiers = { hostDebug: host, hostRelease: host, extensionDebug: extension, extensionRelease: extension };
    return {
        source: `// Generated Xcode project\n${Object.entries(identifiers)
            .map(
                ([id, value], i) =>
                    `${id} = { buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = ${i % 2 ? JSON.stringify(value) : value}; OTHER_SETTING = YES; }; };`,
            )
            .join("\n")}\n`,
        project: {
            objects: {
                extension: {
                    isa: "PBXNativeTarget",
                    productType: "com.apple.product-type.app-extension",
                    buildConfigurationList: "extensionList",
                },
                host: {
                    isa: "PBXNativeTarget",
                    productType: "com.apple.product-type.application",
                    buildConfigurationList: "hostList",
                },
                hostList: { buildConfigurations: ["hostDebug", "hostRelease"] },
                extensionList: { buildConfigurations: ["extensionDebug", "extensionRelease"] },
                ...Object.fromEntries(
                    Object.entries(identifiers).map(([id, value]) => [
                        id,
                        { buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: value } },
                    ]),
                ),
            },
        },
    };
}

function identifiers(source) {
    return [...source.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ("[^"]+"|[^;]+);/g)].map((match) =>
        match[1].startsWith('"') ? JSON.parse(match[1]) : match[1],
    );
}

test("repairs the Xcode 26.3 host/extension mismatch in Debug and Release", () => {
    const { source, project } = fixture();
    const output = normalizeBundleIdentifiers(source, project, "org.bilibilisponsorblock.plugin");
    assert.deepEqual(identifiers(output), [
        "org.bilibilisponsorblock.plugin",
        "org.bilibilisponsorblock.plugin",
        "org.bilibilisponsorblock.plugin.Extension",
        "org.bilibilisponsorblock.plugin.Extension",
    ]);
    assert.equal(output.match(/OTHER_SETTING = YES/g).length, 4);
    assert(output.startsWith("// Generated Xcode project\n"));
    assert.equal(identifiers(source)[0], "org.bilibilisponsorblock.BilibiliSponsorBlock");
});

test("supports custom bundle IDs without relying on target names or order", () => {
    const { source, project } = fixture();
    const output = normalizeBundleIdentifiers(source, project, "net.example.Custom-App");
    assert.deepEqual(identifiers(output), [
        "net.example.Custom-App",
        "net.example.Custom-App",
        "net.example.Custom-App.Extension",
        "net.example.Custom-App.Extension",
    ]);
});

test("is idempotent when the generated project already has matching identifiers", () => {
    const { source, project } = fixture();
    const bundleId = "org.bilibilisponsorblock.plugin";
    const output = normalizeBundleIdentifiers(source, project, bundleId);
    for (const id of ["hostDebug", "hostRelease"])
        project.objects[id].buildSettings.PRODUCT_BUNDLE_IDENTIFIER = bundleId;
    assert.equal(normalizeBundleIdentifiers(output, project, bundleId), output);
});

test("rejects malformed identifiers and unsupported project layouts", () => {
    const { source, project } = fixture();
    for (const value of [undefined, "", "org.example bad", "org.example\n", "org.example;OTHER=YES"]) {
        assert.throws(() => normalizeBundleIdentifiers(source, project, value), /Invalid Safari/);
    }
    const missingExtension = structuredClone(project);
    delete missingExtension.objects.extension;
    assert.throws(() => normalizeBundleIdentifiers(source, missingExtension, "org.example.app"), /one Safari host/);
    const missingSetting = structuredClone(project);
    delete missingSetting.objects.hostDebug.buildSettings.PRODUCT_BUNDLE_IDENTIFIER;
    assert.throws(() => normalizeBundleIdentifiers(source, missingSetting, "org.example.app"), /no bundle identifier/);
});

test("fails closed instead of rewriting unrelated or missing build settings", () => {
    const { source, project } = fixture();
    assert.throws(
        () =>
            normalizeBundleIdentifiers(
                source.replace("PRODUCT_BUNDLE_IDENTIFIER", "OTHER_IDENTIFIER"),
                project,
                "org.example.app",
            ),
        /uniquely locate/,
    );
    assert.throws(
        () =>
            normalizeBundleIdentifiers(
                `${source}\nPRODUCT_BUNDLE_IDENTIFIER = org.bilibilisponsorblock.BilibiliSponsorBlock;`,
                project,
                "org.example.app",
            ),
        /uniquely locate/,
    );
    project.objects.extensionDebug.buildSettings.PRODUCT_BUNDLE_IDENTIFIER =
        project.objects.hostDebug.buildSettings.PRODUCT_BUNDLE_IDENTIFIER;
    assert.throws(() => normalizeBundleIdentifiers(source, project, "org.example.app"), /ambiguous/);
});
