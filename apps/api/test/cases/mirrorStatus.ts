import assert from "assert";
import { generateKeyPairSync } from "crypto";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { MirrorReport, mirrorReportKey, mirrorSequenceKey, signMirrorReport } from "../../src/service/mirrorStatus";
import redis from "../../src/service/redis/redis";
import { client } from "../utils/httpClient";

describe("mirror status reporting", () => {
    const mirrorId = "mirror-status-test.example";
    const originalMode = config.mode;
    const originalCollectorEnabled = config.mirrorStatus.collector.enabled;
    const originalRateLimit = config.mirrorStatus.collector.rateLimitPerMinute;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
    let lastTestSequence = 0;

    before(async () => {
        config.mirrorStatus.collector.enabled = true;
        config.mirrorStatus.collector.rateLimitPerMinute = 100;
        await db.prepare(
            "run",
            `INSERT INTO "mirrors" ("mirrorId", "url", "publicKey", "enabled", "displayOrder", "createdAt")
             VALUES (?, ?, ?, 1, 99, ?)`,
            [mirrorId, "http://mirror-status-test.example:9876", publicKeyDer.toString("base64"), Date.now()],
        );
    });

    after(async () => {
        config.mode = originalMode;
        config.mirrorStatus.collector.enabled = originalCollectorEnabled;
        config.mirrorStatus.collector.rateLimitPerMinute = originalRateLimit;
        await db.prepare("run", `DELETE FROM "mirrors" WHERE "mirrorId" = ?`, [mirrorId]);
        await redis.del(mirrorReportKey(mirrorId));
        await redis.del(mirrorSequenceKey(mirrorId));
    });

    it("accepts a signed report on a read-only mirror route", async () => {
        config.mode = "mirror";
        const request = createSignedRequest(Date.now());
        const response = await client.post("/api/mirror/report", request.body, {
            headers: request.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });

        assert.strictEqual(response.status, 202);
        assert.ok(Date.parse(response.data.acceptedAt) > 0);
        const ttl = Number(await redis.sendCommand(["TTL", mirrorReportKey(mirrorId)]));
        assert.ok(ttl > 0 && ttl <= config.mirrorStatus.collector.reportTtlSeconds);
    });

    it("rejects a replayed report", async () => {
        config.mode = "production";
        const request = createSignedRequest(Date.now() + 1);
        const first = await client.post("/api/mirror/report", request.body, {
            headers: request.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });
        const replay = await client.post("/api/mirror/report", request.body, {
            headers: request.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });

        assert.strictEqual(first.status, 202);
        assert.strictEqual(replay.status, 409);
        assert.strictEqual(replay.data.error, "replayed_report");
    });

    it("rejects a body changed after signing", async () => {
        const request = createSignedRequest(Date.now() + 2);
        const changedBody = Buffer.from(request.body.toString("utf8").replace('"commit":"test"', '"commit":"changed"'));
        const response = await client.post("/api/mirror/report", changedBody, {
            headers: request.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });

        assert.strictEqual(response.status, 401);
        assert.strictEqual(response.data.error, "invalid_signature");
    });

    it("rejects unknown, expired, and oversized reports", async () => {
        const unknown = createSignedRequest(Date.now() + 4);
        unknown.headers["X-Mirror-ID"] = "unknown-mirror.example";
        const unknownResponse = await client.post("/api/mirror/report", unknown.body, {
            headers: unknown.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });
        assert.strictEqual(unknownResponse.status, 401);
        assert.strictEqual(unknownResponse.data.error, "unknown_mirror");

        const expired = createSignedRequest(Date.now() - config.mirrorStatus.collector.clockSkewSeconds * 2000);
        const expiredResponse = await client.post("/api/mirror/report", expired.body, {
            headers: expired.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });
        assert.strictEqual(expiredResponse.status, 401);
        assert.strictEqual(expiredResponse.data.error, "expired_report");

        const oversized = createSignedRequest(Date.now() + 5, {
            padding: "x".repeat(config.mirrorStatus.collector.maxBodyBytes),
        });
        const oversizedResponse = await client.post("/api/mirror/report", oversized.body, {
            headers: oversized.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });
        assert.strictEqual(oversizedResponse.status, 413);
        assert.strictEqual(oversizedResponse.data.error, "report_too_large");
    });

    it("rate limits an authenticated mirror", async () => {
        const previousLimit = config.mirrorStatus.collector.rateLimitPerMinute;
        config.mirrorStatus.collector.rateLimitPerMinute = 0;
        try {
            const request = createSignedRequest(Date.now() + 6);
            const response = await client.post("/api/mirror/report", request.body, {
                headers: request.headers,
                transformRequest: [(body) => body],
                validateStatus: () => true,
            });
            assert.strictEqual(response.status, 429);
            assert.strictEqual(response.data.error, "report_rate_limited");
        } finally {
            config.mirrorStatus.collector.rateLimitPerMinute = previousLimit;
        }
    });

    it("returns only the public report fields", async () => {
        const request = createSignedRequest(Date.now() + 7, { internalAddress: "10.0.0.1" });
        const accepted = await client.post("/api/mirror/report", request.body, {
            headers: request.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });
        assert.strictEqual(accepted.status, 202);

        const response = await client.get("/api/mirror/status");
        const node = response.data.nodes.find((entry: { id: string }) => entry.id === mirrorId);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(node.online, true);
        assert.strictEqual(node.url, "http://mirror-status-test.example:9876");
        assert.strictEqual(node.commit, undefined);
        assert.strictEqual(node.data.postgresSyncLagSeconds, 0.4);
        assert.strictEqual(node.traffic, null);
        assert.strictEqual(node.publicKey, undefined);
        assert.strictEqual(node.internalAddress, undefined);
        assert.strictEqual(JSON.stringify(node).includes("10.0.0.1"), false);
    });

    it("publishes signed QPS with window metadata and strips internal fields", async () => {
        const timestamp = Date.now();
        const traffic = {
            qps1m: 12.5,
            requestCount: 750,
            windowSeconds: 60,
            windowStartedAt: timestamp - 60000,
            windowEndedAt: timestamp,
        };
        const request = createSignedRequest(timestamp, { traffic: { ...traffic, socketPath: "/private.sock" } });
        const accepted = await client.post("/api/mirror/report", request.body, {
            headers: request.headers,
            transformRequest: [(body) => body],
            validateStatus: () => true,
        });
        assert.strictEqual(accepted.status, 202);
        const response = await client.get("/api/mirror/status");
        const node = response.data.nodes.find((entry: { id: string }) => entry.id === mirrorId);
        assert.deepStrictEqual(node.traffic, traffic);
        assert.strictEqual(JSON.stringify(node).includes("private.sock"), false);
    });

    it("rejects inconsistent, stale and invalid QPS windows", async () => {
        for (const changes of [{ qps1m: -1 }, { qps1m: 20 }, { windowSeconds: 120 }, { windowEndedAt: 1 }]) {
            const timestamp = Date.now();
            const request = createSignedRequest(timestamp, {
                traffic: {
                    qps1m: 1,
                    requestCount: 60,
                    windowSeconds: 60,
                    windowStartedAt: timestamp - 60000,
                    windowEndedAt: timestamp,
                    ...changes,
                },
            });
            const response = await client.post("/api/mirror/report", request.body, {
                headers: request.headers,
                transformRequest: [(body) => body],
                validateStatus: () => true,
            });
            assert.strictEqual(response.status, 400);
            assert.strictEqual(response.data.error, "invalid_traffic_metrics");
        }
    });

    it("publishes signed HTTP bandwidth including zero", async () => {
        for (const outBytes of [0, 7500000]) {
            const timestamp = Date.now();
            const traffic = {
                qps1m: 1,
                requestCount: 60,
                windowSeconds: 60,
                windowStartedAt: timestamp - 60000,
                windowEndedAt: timestamp,
                outBytes,
                egressMbps1m: outBytes / 7500000,
            };
            const request = createSignedRequest(timestamp, { traffic });
            const accepted = await client.post("/api/mirror/report", request.body, {
                headers: request.headers,
                transformRequest: [(body) => body],
                validateStatus: () => true,
            });
            assert.strictEqual(accepted.status, 202);
            const response = await client.get("/api/mirror/status");
            const node = response.data.nodes.find((entry: { id: string }) => entry.id === mirrorId);
            assert.deepStrictEqual(node.traffic, traffic);
        }
    });

    it("rejects incomplete and inconsistent HTTP bandwidth", async () => {
        for (const bandwidth of [
            { outBytes: 1 },
            { egressMbps1m: 1 },
            { outBytes: -1, egressMbps1m: 0 },
            { outBytes: 7500000, egressMbps1m: 2 },
            { outBytes: "7500000", egressMbps1m: 1 },
            { outBytes: null, egressMbps1m: null },
        ]) {
            const timestamp = Date.now();
            const request = createSignedRequest(timestamp, {
                traffic: {
                    qps1m: 1,
                    requestCount: 60,
                    windowSeconds: 60,
                    windowStartedAt: timestamp - 60000,
                    windowEndedAt: timestamp,
                    ...bandwidth,
                },
            });
            const response = await client.post("/api/mirror/report", request.body, {
                headers: request.headers,
                transformRequest: [(body) => body],
                validateStatus: () => true,
            });
            assert.strictEqual(response.status, 400);
            assert.strictEqual(response.data.error, "invalid_traffic_metrics");
        }
    });

    function createSignedRequest(timestamp: number, extra: Record<string, unknown> = {}) {
        const report: MirrorReport & Record<string, unknown> = {
            version: 1,
            reportedAt: timestamp,
            role: "mirror",
            commit: "test",
            uptimeSeconds: 60,
            dependencies: {
                api: true,
                postgres: true,
                redis: true,
            },
            data: {
                heartbeatUpdatedAt: timestamp - 1000,
                heartbeatAgeSeconds: 1,
                stale: false,
                postgresSyncLagSeconds: 0.4,
            },
            resources: {
                cpuUsedPercent: 10,
                memoryUsedPercent: 20,
                diskUsedPercent: 30,
            },
            capacity: {
                egressLimitMbps: 8,
            },
            ...extra,
        };
        const body = Buffer.from(JSON.stringify(report), "utf8");
        const headerValue = String(timestamp);
        const sequence = String((lastTestSequence = Math.max(Date.now(), lastTestSequence + 1)));
        const signature = signMirrorReport(mirrorId, headerValue, sequence, body, privateKey);

        return {
            body,
            headers: {
                "Content-Type": "application/json",
                "X-Mirror-ID": mirrorId,
                "X-Mirror-Timestamp": headerValue,
                "X-Mirror-Sequence": sequence,
                "X-Mirror-Signature": signature,
            },
        };
    }
});
