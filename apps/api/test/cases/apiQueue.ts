import assert from "assert";
import sinon from "sinon";
import { ApiQueue } from "../../src/service/api/ApiRateQueue";

describe("API queue recovery", () => {
    it("accepts an immediate same-key request after success", async () => {
        const queue = new ApiQueue(0, 1);
        assert.strictEqual(await queue.callApi("video", () => Promise.resolve("first")), "first");
        assert.strictEqual(await queue.callApi("video", () => Promise.resolve("second")), "second");
    });

    it("accepts an immediate same-key retry after rejection", async () => {
        const queue = new ApiQueue(0, 1);
        const failure = new Error("temporary API failure");
        const result = await queue
            .callApi("video", () => Promise.reject(failure))
            .catch((error) => {
                assert.strictEqual(error, failure);
                return queue.callApi("video", () => Promise.resolve("recovered"));
            });
        assert.strictEqual(result, "recovered");
    });

    it("continues processing after a callback throws synchronously", async () => {
        const queue = new ApiQueue(0, 1);
        await assert.rejects(
            queue.callApi("broken", () => {
                throw new Error("sync failure");
            }),
        );
        assert.strictEqual(await queue.callApi("next", () => Promise.resolve("recovered")), "recovered");
    });

    it("shares in-flight results and waits for the rate interval", async () => {
        const queue = new ApiQueue(20, 1);
        let finish!: (value: string) => void;
        const first = queue.callApi(
            "video",
            () =>
                new Promise<string>((resolve) => {
                    finish = resolve;
                }),
        );
        const duplicate = queue.callApi("video", () => Promise.reject(new Error("duplicate callback ran")));
        await Promise.resolve();
        const completedAt = performance.now();
        finish("shared");
        assert.deepStrictEqual(await Promise.all([first, duplicate]), ["shared", "shared"]);
        await queue.callApi("next", () => {
            assert.ok(performance.now() - completedAt >= 20);
            return Promise.resolve();
        });
    });
});

describe("API queue scheduling boundaries", () => {
    let clock: sinon.SinonFakeTimers;
    beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    });
    afterEach(() => {
        clock.restore();
    });

    for (const synchronous of [false, true]) {
        it(`rejects all duplicate callers and preserves FIFO and cooldown after ${synchronous ? "synchronous" : "asynchronous"} failure`, async () => {
            const queue = new ApiQueue(50, 1);
            const error = new Error("upstream failed");
            const order: string[] = [];
            const first = queue.callApi("a", () => {
                order.push("a");
                if (synchronous) throw error;
                return Promise.reject(error);
            });
            const duplicates = Array.from({ length: 20 }, () =>
                queue.callApi("a", () => {
                    throw new Error("duplicate executed");
                }),
            );
            const failures = Promise.all([first, ...duplicates].map((p) => assert.rejects(p, (e) => e === error)));
            const b = queue.callApi("b", () => {
                order.push("b");
                return Promise.resolve("B");
            });
            const bDuplicate = queue.callApi("b", () => {
                throw new Error("queued duplicate executed");
            });
            const c = queue.callApi("c", () => {
                order.push("c");
                return Promise.resolve("C");
            });
            await clock.tickAsync(0);
            await failures;
            await clock.tickAsync(49);
            assert.deepStrictEqual(order, ["a"]);
            await clock.tickAsync(1);
            assert.deepStrictEqual(await Promise.all([b, bDuplicate]), ["B", "B"]);
            await clock.tickAsync(49);
            assert.deepStrictEqual(order, ["a", "b"]);
            await clock.tickAsync(1);
            assert.strictEqual(await c, "C");
            assert.deepStrictEqual(order, ["a", "b", "c"]);
        });
    }

    it("serializes an empty key and measures cooldown from completion", async () => {
        const queue = new ApiQueue(50, 1);
        let finish!: (result: string) => void;
        let secondStarted = false;
        const first = queue.callApi(
            "",
            () =>
                new Promise<string>((resolve) => {
                    finish = resolve;
                }),
        );
        const duplicate = queue.callApi("", () => {
            throw new Error("duplicate executed");
        });
        const second = queue.callApi("next", () => {
            secondStarted = true;
            return Promise.resolve("next");
        });
        await clock.tickAsync(100);
        assert.strictEqual(secondStarted, false);
        finish("empty-key");
        await clock.tickAsync(0);
        assert.deepStrictEqual(await Promise.all([first, duplicate]), ["empty-key", "empty-key"]);
        await clock.tickAsync(49);
        assert.strictEqual(secondStarted, false);
        await clock.tickAsync(1);
        assert.strictEqual(await second, "next");
    });

    it("handles repeated same-key failures without losing retries", async () => {
        const queue = new ApiQueue(10, 1);
        let calls = 0;
        for (let i = 0; i < 10; i++) {
            const attempt = queue.callApi("retry", () => {
                calls++;
                return Promise.reject(new Error("retry"));
            });
            const checked = assert.rejects(attempt, /retry/);
            await clock.tickAsync(10);
            await checked;
        }
        const recovered = queue.callApi("retry", () => {
            calls++;
            return Promise.resolve("ok");
        });
        await clock.tickAsync(10);
        assert.strictEqual(await recovered, "ok");
        assert.strictEqual(calls, 11);
    });

    for (const value of [undefined, null, false, 0, ""]) {
        it(`delivers the falsy result ${JSON.stringify(value)} to every waiter`, async () => {
            const queue = new ApiQueue(0, 1);
            const requests = Array.from({ length: 10 }, () => queue.callApi("falsy", () => Promise.resolve(value)));
            await clock.tickAsync(0);
            assert.deepStrictEqual(await Promise.all(requests), Array(10).fill(value));
        });
    }
    it("restarts scheduling after an idle period and merges immediate retries", async () => {
        const queue = new ApiQueue(10, 1);
        const first = queue.callApi("video", () => Promise.resolve("first"));
        await clock.tickAsync(0);
        assert.strictEqual(await first, "first");
        let calls = 0;
        const retries = Array.from({ length: 20 }, () =>
            queue.callApi("video", () => {
                calls++;
                return Promise.resolve("retry");
            }),
        );
        await clock.tickAsync(9);
        assert.strictEqual(calls, 0);
        await clock.tickAsync(1);
        assert.deepStrictEqual(await Promise.all(retries), Array(20).fill("retry"));
        assert.strictEqual(calls, 1);
        await clock.tickAsync(100);
        const afterIdle = queue.callApi("video", () => Promise.resolve("after idle"));
        await clock.tickAsync(0);
        assert.strictEqual(await afterIdle, "after idle");
    });
});
