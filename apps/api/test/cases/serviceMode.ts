import assert from "assert";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { SBSConfig } from "../../src/types/config.model";
import { applyServiceMode, getServiceRole } from "../../src/utils/serviceMode";
import { client } from "../utils/httpClient";
import { updateMirrorHeartbeat } from "../../src/service/mirrorHeartbeat";

describe("service modes", () => {
    const originalMode = config.mode;

    afterEach(() => {
        config.mode = originalMode;
    });

    it("forces safe settings for an official mirror", () => {
        const mirrorConfig = JSON.parse(JSON.stringify(config)) as SBSConfig;
        mirrorConfig.mode = "mirror";
        mirrorConfig.readOnly = false;
        mirrorConfig.createDatabaseIfNotExist = true;
        mirrorConfig.userCounterURL = "https://counter.example.invalid";
        mirrorConfig.crons = { enabled: true } as SBSConfig["crons"];
        mirrorConfig.dumpDatabase.enabled = true;
        mirrorConfig.cloudflareCache.enabled = true;

        applyServiceMode(mirrorConfig);

        assert.strictEqual(mirrorConfig.readOnly, true);
        assert.strictEqual(mirrorConfig.createDatabaseIfNotExist, false);
        assert.strictEqual(mirrorConfig.userCounterURL, null);
        assert.strictEqual(mirrorConfig.crons.enabled, false);
        assert.strictEqual(mirrorConfig.dumpDatabase.enabled, false);
        assert.strictEqual(mirrorConfig.cloudflareCache.enabled, false);
    });

    it("maps deployment modes to public roles", () => {
        assert.strictEqual(getServiceRole("production"), "primary");
        assert.strictEqual(getServiceRole("mirror"), "mirror");
        assert.strictEqual(getServiceRole("community-mirror"), "community-mirror");
    });

    it("applies the same safety settings to the reserved community mode", () => {
        const communityConfig = JSON.parse(JSON.stringify(config)) as SBSConfig;
        communityConfig.mode = "community-mirror";
        communityConfig.readOnly = false;
        communityConfig.crons = { enabled: true } as SBSConfig["crons"];

        applyServiceMode(communityConfig);

        assert.strictEqual(communityConfig.readOnly, true);
        assert.strictEqual(communityConfig.crons.enabled, false);
    });

    it("rejects unknown modes during startup configuration", () => {
        const invalidConfig = JSON.parse(JSON.stringify(config)) as SBSConfig;
        invalidConfig.mode = "unknown" as SBSConfig["mode"];
        assert.throws(() => applyServiceMode(invalidConfig), /Unsupported service mode/);
    });

    it("blocks write methods on a mirror", async () => {
        config.mode = "mirror";

        const response = await client.post("/api/skipSegments", {}, { validateStatus: () => true });

        assert.strictEqual(response.status, 405);
        assert.strictEqual(response.data.error, "read_only_mirror");
        assert.strictEqual(response.headers["x-bsb-service-role"], "mirror");
    });

    it("blocks legacy GET endpoints with side effects on a mirror", async () => {
        config.mode = "community-mirror";

        const response = await client.get("/api/voteOnSponsorTime", { validateStatus: () => true });

        assert.strictEqual(response.status, 405);
        assert.strictEqual(response.data.error, "read_only_mirror");
    });

    it("reports mirror capabilities without internal topology", async () => {
        config.mode = "mirror";

        const response = await client.get("/api/capabilities");

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.role, "mirror");
        assert.strictEqual(response.data.readOnly, true);
        assert.strictEqual(response.data.writePolicy, "upstream-only");
        assert.strictEqual(response.data.dataSource, "replica");
        assert.strictEqual(response.data.commit, undefined);
        assert.strictEqual(response.data.hostname, undefined);
    });

    it("reports the replicated data heartbeat", async () => {
        await updateMirrorHeartbeat();
        config.mode = "mirror";

        const response = await client.get("/api/capabilities");

        assert.strictEqual(response.status, 200);
        assert.ok(Date.parse(response.data.heartbeat.updatedAt) > 0);
        assert.ok(response.data.heartbeat.ageSeconds <= 1);
        assert.strictEqual(response.data.heartbeat.stale, false);
    });

    it("removes detailed status fields on mirrors", async () => {
        config.mode = "community-mirror";

        const response = await client.get("/api/status");

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.role, "community-mirror");
        assert.strictEqual(response.data.hostname, undefined);
        assert.strictEqual(response.data.postgresStats, undefined);
        assert.strictEqual(response.data.redisStats, undefined);

        const hiddenField = await client.get("/api/status/hostname", { validateStatus: () => true });
        assert.strictEqual(hiddenField.status, 404);
    });

    it("rejects database run operations when read-only is enabled", async () => {
        const databaseConfig = (db as any).config as { readOnly: boolean };
        const originalReadOnly = databaseConfig.readOnly;
        databaseConfig.readOnly = true;

        try {
            await assert.rejects(
                db.prepare("run", "UPDATE config SET value = value WHERE key = ?", ["version"]),
                /Database writes are disabled in read-only mode/,
            );
        } finally {
            databaseConfig.readOnly = originalReadOnly;
        }
    });
});
