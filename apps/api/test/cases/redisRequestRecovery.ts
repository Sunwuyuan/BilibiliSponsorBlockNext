import assert from "assert";
import sinon from "sinon";
import lz4 from "lz4-napi";
import redis, { TooManyActiveConnectionsError } from "../../src/service/redis/redis";
import { QueryCacher } from "../../src/utils/queryCacher";
import { config } from "../../src/config";

describe("Redis request recovery", () => {
    it("shares a failed read and allows the next request to retry", async () => {
        const failure = new Error("temporary Redis failure");
        let rejectRead!: (reason: Error) => void;
        const pending = new Promise<string>((_, reject) => {
            rejectRead = reject;
        });
        const get = sinon.stub(redis, "get");
        get.onFirstCall().returns(pending);
        get.onSecondCall().resolves(null);
        try {
            const first = redis.getWithCache("recovery-read");
            const second = redis.getWithCache("recovery-read");
            assert.strictEqual(get.callCount, 1);
            const failures = Promise.all([
                assert.rejects(first, (error) => error === failure),
                assert.rejects(second, (error) => error === failure),
            ]);
            rejectRead(failure);
            await failures;
            assert.strictEqual(await redis.getWithCache("recovery-read"), null);
            assert.strictEqual(get.callCount, 2);
        } finally {
            get.restore();
        }
    });

    it("retries after compressed data cannot be decoded", async () => {
        const previous = config.redis.useCompression;
        config.redis.useCompression = true;
        const uncompress = sinon.stub(lz4, "uncompress").rejects(new Error("invalid compressed data"));
        const get = sinon.stub(redis, "get");
        get.onFirstCall().resolves(Buffer.from("invalid lz4 data").toString("base64"));
        get.onSecondCall().resolves(null);
        try {
            await assert.rejects(redis.getWithCache("recovery-compression"));
            assert.strictEqual(await redis.getWithCache("recovery-compression"), null);
            assert.strictEqual(get.callCount, 2);
        } finally {
            get.restore();
            uncompress.restore();
            config.redis.useCompression = previous;
        }
    });
});

describe("Redis request boundaries", () => {
    let sandbox: sinon.SinonSandbox;
    let previousCompression: boolean;
    beforeEach(() => {
        sandbox = sinon.createSandbox();
        previousCompression = config.redis.useCompression;
    });
    afterEach(() => {
        sandbox.restore();
        config.redis.useCompression = previousCompression;
    });

    for (const compression of [false, true]) {
        it(`shares concurrent successes and releases completed requests (compression=${compression})`, async () => {
            config.redis.useCompression = compression;
            const encoded = compression ? (await lz4.compress(Buffer.from("value"))).toString("base64") : "value";
            let finish!: (value: string) => void;
            const get = sandbox.stub(redis, "get").returns(
                new Promise<string>((resolve) => {
                    finish = resolve;
                }),
            );
            const key = `edge-success-${compression}`;
            const requests = Array.from({ length: 50 }, () => redis.getWithCache(key));
            assert.strictEqual(get.callCount, 1);
            finish(encoded);
            assert.deepStrictEqual(await Promise.all(requests), Array(50).fill("value"));
            get.resolves(null);
            assert.strictEqual(await redis.getWithCache(key), null);
            assert.strictEqual(get.callCount, 2);
        });

        for (const outcome of ["value", "miss", "failure"]) {
            it(`allows fresh caching after invalidation during a ${outcome} read (compression=${compression})`, async () => {
                config.redis.useCompression = compression;
                const key = `reputation.edge-${compression}-${outcome}-${Date.now()}`;
                const encode = async (value: string) => (compression ? (await lz4.compress(Buffer.from(value))).toString("base64") : value);
                const stale = await encode("stale");
                const fresh = await encode("fresh");
                let finish!: (value: string) => void;
                let fail!: (error: Error) => void;
                const get = sandbox.stub(redis, "get");
                get.onFirstCall().returns(
                    new Promise<string>((resolve, reject) => {
                        finish = resolve;
                        fail = reject;
                    }),
                );
                get.onSecondCall().resolves(fresh);
                const first = redis.getWithCache(key);
                const checked = outcome === "failure" ? assert.rejects(first, /read failed/) : first;
                try {
                    await redis.del(key);
                    if (outcome === "failure") fail(new Error("read failed"));
                    else finish(outcome === "miss" ? null : stale);
                    const result = await checked;
                    if (outcome !== "failure") assert.strictEqual(result, outcome === "miss" ? null : "stale");
                    assert.strictEqual(await redis.getWithCache(key), "fresh");
                    assert.strictEqual(await redis.getWithCache(key), "fresh");
                    assert.strictEqual(get.callCount, 2, "fresh value should be cached after the old request settles");
                } finally {
                    await redis.del(key);
                }
            });
        }
    }

    it("does not let a failed key block unrelated reads or repeated recovery", async () => {
        const get = sandbox.stub(redis, "get");
        get.callsFake((key) => (key === "edge-bad" ? Promise.reject(undefined) : Promise.resolve(null)));
        for (let i = 0; i < 3; i++) {
            const results = await Promise.allSettled([redis.getWithCache("edge-bad"), redis.getWithCache("edge-good")]);
            assert.deepStrictEqual(results, [
                { status: "rejected", reason: undefined },
                { status: "fulfilled", value: null },
            ]);
        }
        get.resolves(null);
        assert.strictEqual(await redis.getWithCache("edge-bad"), null);
        assert.strictEqual(get.callCount, 7);
        // Allow unhandled-rejection events to fire before the test finishes.
        await new Promise<void>((resolve) => setImmediate(resolve));
    });

    for (const key of ["constructor", "__proto__", "toString", ""]) {
        it(`treats ${JSON.stringify(key)} as a normal cache key`, async () => {
            const get = sandbox.stub(redis, "get").resolves(null);
            assert.strictEqual(await redis.getWithCache(key), null);
            assert.strictEqual(get.callCount, 1);
        });
    }

    it("does not cache a value invalidated during decompression", async () => {
        config.redis.useCompression = true;
        const key = `reputation.edge-decompress-${Date.now()}`;
        let finish!: (value: Buffer) => void;
        let started!: () => void;
        const decoding = new Promise<void>((resolve) => {
            started = resolve;
        });
        const decode = sandbox.stub(lz4, "uncompress");
        decode.onFirstCall().callsFake(() => {
            started();
            return new Promise<Buffer>((resolve) => {
                finish = resolve;
            });
        });
        decode.onSecondCall().resolves(Buffer.from("fresh"));
        const get = sandbox.stub(redis, "get").resolves("encoded");
        const read = redis.getWithCache(key);
        try {
            await decoding;
            await redis.del(key);
            finish(Buffer.from("stale"));
            assert.strictEqual(await read, "stale");
            assert.strictEqual(await redis.getWithCache(key), "fresh");
            assert.strictEqual(await redis.getWithCache(key), "fresh");
            assert.strictEqual(get.callCount, 2);
        } finally {
            await redis.del(key);
        }
    });
    it("does not create an unhandled rejection when every caller handles failure", async () => {
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", listener);
        sandbox.stub(redis, "get").rejects(new Error("handled failure"));
        try {
            const callers = Array.from({ length: 20 }, () => redis.getWithCache("edge-handled"));
            await Promise.all(callers.map((caller) => assert.rejects(caller, /handled failure/)));
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.deepStrictEqual(unhandled, []);
        } finally {
            process.removeListener("unhandledRejection", listener);
        }
    });

    for (const overloaded of [false, true]) {
        it(`recovers through QueryCacher after ${overloaded ? "overload rejection" : "a read error with database fallback"}`, async () => {
            const key = `edge-query-cacher-${overloaded}`;
            const failure = overloaded ? new TooManyActiveConnectionsError("overloaded") : new Error("read failed");
            const get = sandbox.stub(redis, "get");
            get.onFirstCall().rejects(failure);
            get.onSecondCall().resolves(null);
            sandbox.stub(redis, "setExWithCache").resolves("OK");
            const fetch = sandbox.stub().resolves({ value: "database" });
            if (overloaded) {
                await assert.rejects(QueryCacher.get(fetch, key), (error) => error === failure);
                assert.strictEqual(fetch.callCount, 0);
            } else {
                assert.deepStrictEqual(await QueryCacher.get(fetch, key), { value: "database" });
                assert.strictEqual(fetch.callCount, 1);
            }
            assert.deepStrictEqual(await QueryCacher.get(fetch, key), { value: "database" });
            assert.strictEqual(get.callCount, 2);
            assert.strictEqual(fetch.callCount, overloaded ? 1 : 2);
        });
    }
});
