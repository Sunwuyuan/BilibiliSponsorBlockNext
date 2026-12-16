/* eslint-disable @typescript-eslint/no-var-requires */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const webpack = require("webpack");
const path = require("path");
const { validate } = require("schema-utils");
const fs = require("fs");

const baseManifest = require("../manifest/manifest.json");
const firefoxManifestExtra = require("../manifest/firefox-manifest-extra.json");
const chromeManifestExtra = require("../manifest/chrome-manifest-extra.json");
const safariManifestExtra = require("../manifest/safari-manifest-extra.json");

// schema for options object
const schema = {
    type: "object",
    properties: {
        browser: {
            type: "string",
        },
        pretty: {
            type: "boolean",
        },
        steam: {
            type: "string",
        },
    },
};

class BuildManifest {
    constructor(options = {}) {
        validate(schema, options, "Build Manifest Plugin");

        this.options = options;
    }

    apply() {
        const distFolder = path.resolve(__dirname, "../dist/");
        const distManifestFile = path.resolve(distFolder, "manifest.json");
        const manifest = JSON.parse(JSON.stringify(baseManifest));

        // Add missing manifest elements
        if (this.options.browser.toLowerCase() === "firefox") {
            mergeObjects(manifest, firefoxManifestExtra);
        } else if (this.options.browser.toLowerCase() === "safari") {
            mergeObjects(manifest, safariManifestExtra);
        } else if (
            this.options.browser.toLowerCase() === "chrome" ||
            this.options.browser.toLowerCase() === "chromium" ||
            this.options.browser.toLowerCase() === "edge"
        ) {
            mergeObjects(manifest, chromeManifestExtra);
        }

        if (!this.options.pretty) {
            const devPatterns = ["http://127.0.0.1/*", "http://localhost/*"];
            if (Array.isArray(manifest.host_permissions)) {
                for (const pattern of devPatterns) {
                    if (!manifest.host_permissions.includes(pattern)) manifest.host_permissions.push(pattern);
                }
            } else if (Array.isArray(manifest.permissions)) {
                for (const pattern of devPatterns) {
                    if (!manifest.permissions.includes(pattern)) manifest.permissions.push(pattern);
                }
            }
            if (Array.isArray(manifest.content_scripts)) {
                for (const cs of manifest.content_scripts) {
                    if (Array.isArray(cs.js) && cs.js.some((f) => f.includes("webappBridge.js"))) {
                        for (const pattern of devPatterns) {
                            if (!cs.matches.includes(pattern)) cs.matches.push(pattern);
                        }
                    }
                }
            }
        }

        let result = JSON.stringify(manifest);
        if (this.options.pretty) result = JSON.stringify(manifest, null, 2);

        fs.mkdirSync(distFolder, { recursive: true });
        fs.writeFileSync(distManifestFile, result);
    }
}

function mergeObjects(object1, object2) {
    for (const key in object2) {
        if (key in object1) {
            if (Array.isArray(object1[key])) {
                object1[key] = object1[key].concat(object2[key]);
            } else if (typeof object1[key] == "object") {
                mergeObjects(object1[key], object2[key]);
            } else {
                object1[key] = object2[key];
            }
        } else {
            object1[key] = object2[key];
        }
    }
}

module.exports = BuildManifest;
