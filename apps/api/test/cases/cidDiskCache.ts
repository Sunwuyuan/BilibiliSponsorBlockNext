import assert from "assert";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import sinon from "sinon";
import { CidDiskCache } from "../../src/service/cid/cidDiskCache";

describe("bounded CID file cache", () => {
    let directory: string, cache: CidDiskCache;
    let sandbox: sinon.SinonSandbox;
    beforeEach(async () => {
        sandbox = sinon.createSandbox();
        directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-cid-cache-test-"));
        cache = new CidDiskCache(directory, 4096, 4);
        await cache.cleanup();
    });
    afterEach(async () => {
        cache.close();
        sandbox.restore();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it("persists across instances and hashes keys instead of accepting paths", async () => {
        const key = "../../outside";
        await cache.set(key, { answer: 42 }, 600);
        cache.close();
        cache = new CidDiskCache(directory, 4096, 4);
        assert.deepStrictEqual(await cache.get(key), { answer: 42 });
        assert.strictEqual(path.dirname(cache.filePath(key)), directory);
        assert.ok(((await fs.stat(cache.filePath(key))).mode & 0o777) === 0o600);
    });

    it("never serves expired values and removes them on cleanup", async () => {
        await cache.set("expired", "value", 1);
        const clock = sandbox.useFakeTimers({ now: Date.now() + 2000, toFake: ["Date"] });
        assert.strictEqual(await cache.get("expired"), null);
        await cache.cleanup();
        assert.deepStrictEqual(await fs.readdir(directory), []);
        clock.restore();
    });

    it("sweeps expired files on startup and periodically without cache requests", async () => {
        await cache.set("expired", "value", 1);
        cache.close();
        const clock = sandbox.useFakeTimers({ now: Date.now() + 2000, toFake: ["Date", "setInterval", "clearInterval"] });
        cache = new CidDiskCache(directory, 4096, 4);
        // Await the startup sweep without explicitly running a second sweep.
        await cache.get("absent");
        assert.deepStrictEqual(await fs.readdir(directory), []);
        await cache.set("later", "value", 600);
        await clock.tickAsync(3600000);
        await cache.get("absent");
        assert.deepStrictEqual(await fs.readdir(directory), []);
        cache.close();
        clock.restore();
    });

    it("enforces byte and entry limits under concurrent writes and overwrites", async () => {
        await Promise.all(Array.from({ length: 30 }, (_, i) => cache.set(`key-${i}`, "x".repeat(1400), 600 + i)));
        await Promise.all(Array.from({ length: 8 }, () => cache.set("same-key", "x".repeat(1400), 900)));
        const names = await fs.readdir(directory);
        const sizes = await Promise.all(names.map(async (name) => (await fs.stat(path.join(directory, name))).size));
        assert.ok(sizes.reduce((a, b) => a + b, 0) <= 4096);
        assert.ok(names.length <= 4);
        assert.ok(names.every((name) => name.endsWith(".json")));
        assert.strictEqual(await cache.get("same-key"), "x".repeat(1400));
        assert.strictEqual(await cache.get("key-0"), null);
        await Promise.all(Array.from({ length: 8 }, (_, i) => cache.set(`small-${i}`, i, 600)));
        assert.ok((await fs.readdir(directory)).length <= 4);
    });

    it("handles corrupt, oversized and symlinked files as cache misses", async () => {
        await cache.set("bad", "value", 600);
        await fs.writeFile(cache.filePath("bad"), "{bad-json");
        const future = new Date(Date.now() + 600000);
        await fs.utimes(cache.filePath("bad"), future, future);
        assert.strictEqual(await cache.get("bad"), null);
        await fs.writeFile(cache.filePath("large"), "x".repeat(1024 * 1024 + 1));
        await fs.utimes(cache.filePath("large"), future, future);
        assert.strictEqual(await cache.get("large"), null);
        await fs.symlink(cache.filePath("bad"), cache.filePath("link"));
        assert.strictEqual(await cache.get("link"), null);
        await cache.cleanup();
        assert.ok(!(await fs.readdir(directory)).includes(path.basename(cache.filePath("large"))));
    });

    it("cleans interrupted writes but leaves unrelated files alone", async () => {
        const temporary = `${"a".repeat(64)}.00000000-0000-0000-0000-000000000000.tmp`;
        await fs.writeFile(path.join(directory, temporary), "partial");
        await fs.writeFile(path.join(directory, "unrelated.txt"), "keep");
        await cache.cleanup();
        assert.deepStrictEqual(await fs.readdir(directory), ["unrelated.txt"]);
    });

    it("skips oversized writes and survives disk failures without a partial cache entry", async () => {
        await cache.set("oversized", "x".repeat(5000), 600);
        assert.strictEqual(await cache.get("oversized"), null);
        const write = sandbox.stub(fs, "writeFile").rejects(Object.assign(new Error("test disk full"), { code: "ENOSPC" }));
        await cache.set("failed", "value", 600);
        assert.strictEqual(await cache.get("failed"), null);
        assert.deepStrictEqual(await fs.readdir(directory), []);
        write.restore();
        await cache.set("recovered", "value", 600);
        assert.strictEqual(await cache.get("recovered"), "value");
    });
});
