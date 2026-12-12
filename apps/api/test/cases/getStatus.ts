import assert from "assert";
import { db } from "../../src/databases/databases";
import { client } from "../utils/httpClient";
import { config } from "../../src/config";
import sinon from "sinon";

let dbVersion: number;

describe("getStatus", () => {
    const endpoint = "/api/status";
    before(async () => {
        dbVersion = (await db.prepare("get", "SELECT key, value FROM config where key = ?", ["version"])).value;
    });

    it("Should be able to get status", () =>
        client.get(endpoint)
            .then(res => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                assert.ok(data.uptime); // uptime should be greater than 1s
                assert.strictEqual(data.commit, "test");
                assert.strictEqual(data.db, Number(dbVersion));
                assert.ok(data.startTime);
                assert.ok(data.processTime >= 0);
                assert.ok(data.loadavg.length == 2);
            })
    );

    it("Should be able to get uptime only", () =>
        client.get(`${endpoint}/uptime`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.ok(Number(res.data) >= 1); // uptime should be greater than 1s
            })
    );

    it("Should be able to get commit only", () =>
        client.get(`${endpoint}/commit`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.strictEqual(res.data, "test"); // commit should be test
            })
    );

    it("Should be able to get db only", () =>
        client.get(`${endpoint}/db`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.strictEqual(Number(res.data), Number(dbVersion)); // commit should be test
            })
    );

    it("Should be able to get startTime only", () =>
        client.get(`${endpoint}/startTime`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                const now = Date.now();
                assert.ok(Number(res.data) <= now); // startTime should be more than now
            })
    );

    it("Should be able to get processTime only", () =>
        client.get(`${endpoint}/processTime`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.ok(Number(res.data) >= 0);
            })
    );

    it("Should be able to get loadavg only", () =>
        client.get(`${endpoint}/loadavg`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.ok(Number(res.data[0]) >= 0);
                assert.ok(Number(res.data[1]) >= 0);
            })
    );

    it("Should be able to get statusRequests only", function () {
        if (!config.redis?.enabled) this.skip();
        return client.get(`${endpoint}/statusRequests`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.ok(Number(res.data) > 1);
            });
    });

    it("Should be able to get status with statusRequests", function () {
        if (!config.redis?.enabled) this.skip();
        return client.get(endpoint)
            .then(res => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                assert.ok(data.statusRequests > 2);
            });
    });

    it("Should be able to get redis latency", function () {
        if (!config.redis?.enabled) this.skip();
        return client.get(endpoint)
            .then(res => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                assert.ok(data.redisProcessTime >= 0);
            });
    });

    it("Should return unknown if commit is not present", (done) => {
        const headCommitStub = sinon.stub((global as any), "HEADCOMMIT").value(undefined);
        client.get(`${endpoint}/commit`)
            .then(res => {
                assert.strictEqual(res.status, 200);
                assert.strictEqual(res.data, "unknown");
                done();
            })
            .catch(err => done(err))
            .finally(() => headCommitStub.restore());
    });
});

describe("getReady", () => {
    it("returns ready when an unlimited PostgreSQL request limit is configured", async () => {
        const postgres = config.postgres;
        const originalEnabled = postgres.enabled;
        const originalLimit = postgres.maxActiveRequests;
        const database = db as any;
        const originalGetStats = database.getStats;

        postgres.enabled = true;
        postgres.maxActiveRequests = 0;
        database.getStats = () => ({ activeRequests: 0, avgReadTime: 1 });

        try {
            const response = await client.get("/api/ready");

            assert.strictEqual(response.status, 200);
        } finally {
            postgres.enabled = originalEnabled;
            postgres.maxActiveRequests = originalLimit;
            if (originalGetStats) database.getStats = originalGetStats;
            else delete database.getStats;
        }
    });

    it("returns 500 when PostgreSQL reaches its configured request limit", async () => {
        const postgres = config.postgres;
        const originalEnabled = postgres.enabled;
        const originalLimit = postgres.maxActiveRequests;
        const database = db as any;
        const originalGetStats = database.getStats;

        postgres.enabled = true;
        postgres.maxActiveRequests = 10;
        database.getStats = () => ({ activeRequests: 8, avgReadTime: 1 });

        try {
            const response = await client.get("/api/ready", { validateStatus: () => true });

            assert.strictEqual(response.status, 500);
        } finally {
            postgres.enabled = originalEnabled;
            postgres.maxActiveRequests = originalLimit;
            if (originalGetStats) database.getStats = originalGetStats;
            else delete database.getStats;
        }
    });

    it("returns a safe request ID without echoing an invalid incoming value", async () => {
        const response = await client.get("/api/ready", {
            headers: { "X-Request-ID": "invalid request id" },
        });

        assert.strictEqual(response.status, 200);
        assert.match(response.headers["x-request-id"], /^[A-Za-z0-9._-]{8,128}$/);
        assert.notStrictEqual(response.headers["x-request-id"], "invalid request id");
    });

    it("preserves a valid incoming request ID", async () => {
        const requestID = "deployment-check-123";
        const response = await client.get("/api/ready", {
            headers: { "X-Request-ID": requestID },
        });

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers["x-request-id"], requestID);
    });
});
