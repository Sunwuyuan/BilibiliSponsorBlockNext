const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { Journal, signature, account, hash } = require("./journal.cjs");
const { sync } = require("./network.cjs");
test("loopback development journal keeps the browser origin and starts without peers", () => {
    const dir = mkdtempSync(join(tmpdir(), "bsb-local-fed-")),
        url = "http://127.0.0.1:8000";
    try {
        assert.throws(() => new Journal(dir, url), /HTTPS origin required/);
        assert.throws(() => new Journal(dir, "http://other.example", true), /loopback origin required/);
        const j = new Journal(dir, url, true);
        try {
            assert.equal(j.descriptor().body.url, url);
            assert.deepEqual(j.peers(), []);
        } finally {
            j.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("public directory filters before pagination and preserves the full directory response", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bsb-directory-"));
    const url = "http://127.0.0.1:8000";
    const j = new Journal(dir, url, true);
    for (let i = 0; i < 12; i++) j.policy(`https://peer-${i}.example`, "normal");
    j.policy("https://peer-hidden.example", "blocked");
    j.db.close();
    const app = require("express")();
    const stop = require("./http.cjs").install(app, { url, dir, localOnly: true, scan: async () => {} });
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const read = async (query) => (await fetch(`http://127.0.0.1:${server.address().port}/api/federation/servers` + query)).json();
    try {
        const all = await read("");
        assert.equal(all.length, 13);
        assert.equal(all[0].local, true);
        assert.deepEqual(await read("?page=3&size=10&q=PEER"), { page: 2, total: 12, items: all.slice(11) });
        assert.deepEqual(await read("?page=1&q=" + all[0].key), { page: 1, total: 1, items: [all[0]] });
        assert.deepEqual(await read("?page=1&q=hidden"), { page: 1, total: 0, items: [] });
    } finally {
        stop();
        await new Promise((resolve) => server.close(resolve));
        rmSync(dir, { recursive: true, force: true });
    }
});
test("new public node trusts official peer once and preserves operator changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "bsb-default-policy-")),
        url = "https://new.example";
    let j = new Journal(dir, url);
    try {
        assert.deepEqual(
            j.peers().map((p) => [p.url, p.mode]),
            [["https://bsb.wuyuan.dev", "trusted"]],
        );
        j.policy(j.peers()[0].url, "normal");
        j.db.close();
        j = new Journal(dir, url);
        assert.equal(j.peers()[0].mode, "normal");
    } finally {
        j.db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("later binding, signed replica replay, inherited blocks, local untrust and tampering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bsb-fed-")),
        a = new Journal(join(dir, "a"), "https://a.example"),
        b = new Journal(join(dir, "b"), "https://b.example"),
        k = new Journal(join(dir, "k"), "https://k.example");
    try {
        const user = hash("public test id");
        k.append("link", user, { key: k.pub, acceptance: signature(k.key, "link", { origin: k.url, user, key: k.pub }) });
        assert.equal(k.binding(k.pub), account(k.pub));
        assert.equal(k.profile(user, 999).bindings.length, 0);
        assert.equal(k.profile(user, 999).history[0].body.kind, "link");
        assert.equal(k.feed(0)[0].body.kind, "link");
        a.observe("name", account(k.pub), { name: "before linking" });
        const accept = signature(k.key, "derived", { origin: a.url, user, key: k.pub });
        a.recordDerived(user, k.pub, accept);
        const seq = a.recordDerived(user, k.pub, accept);
        assert.equal(seq, 2);
        assert.throws(() => a.recordDerived(hash("another user"), k.pub, accept));
        b.discover(a.url);
        b.policy(a.url, "trusted");
        a.policy("https://blocked.example", "blocked");
        a.discover(b.url);
        const read = async (_, p) => (p.endsWith("/node") ? a.descriptor() : a.feed(Number(p.split("=").pop())));
        await sync(b, a.url, read);
        await sync(b, a.url, read);
        assert.equal(b.last(a.url).seq, 2);
        assert.ok(b.blocked().has("https://blocked.example"));
        assert.equal(b.profile(user, 999).history.length, 2);
        assert.equal(b.profile(user, 1).nameRecord.data.name, "before linking");
        assert.deepEqual(b.profile(k.pub, 1).activityOrigins, [a.url]);
        b.policy(a.url, "normal");
        assert.ok(!b.blocked().has("https://blocked.example"));
        assert.equal(b.profile(user, 999).bindings.length, 0);
        b.policy(a.url, "blocked");
        assert.equal(b.profile(user, 999).history.length, 0);
        assert.equal(b.profile(k.pub, 999).nameRecord, null);
        assert.deepEqual(b.profile(k.pub, 999).activityOrigins, []);
        b.policy(a.url, "trusted");
        a.policy("https://blocked.example", "normal");
        await sync(b, a.url, read);
        assert.ok(!b.blocked().has("https://blocked.example"));
        a.observe("name", user, { name: "public name" });
        const batch = a.feed(2);
        batch[0].body.data.name = "tampered";
        assert.throws(() => b.receive(a.url, a.pub, batch));
        assert.equal(b.last(a.url).seq, 2);
        await sync(b, a.url, read);
        assert.equal(b.profile(user, 999).current.length, 2);
        assert.equal(b.profile(k.pub, 1).nameRecord.data.name, "public name");
    } finally {
        for (const j of [a, b, k]) j.db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("YouTube bindings, votes and withdrawals stay separate from imported segments", () => {
    const dir = mkdtempSync(join(tmpdir(), "bsb-port-events-")),
        a = new Journal(join(dir, "a"), "https://a.example"),
        b = new Journal(join(dir, "b"), "https://b.example");
    try {
        const user = hash("contributor"),
            port = { uuid: "shared", video: "BV1Me7wzSEUz", youtube: "p4UoJ205kdQ", cid: "30245847212", votes: 0 };
        a.observe("segment", user, {
            uuid: port.uuid,
            video: port.video,
            cid: port.cid,
            category: "intro",
            action: "skip",
            start: 0,
            end: 10,
            votes: 0,
        });
        a.observe("port", user, port);
        a.observe("port", user, { ...port, votes: 1 });
        a.observe("unport", user, { uuid: port.uuid });
        b.receive(a.url, a.pub, a.feed(0));
        const profile = b.profile(user, 999);
        assert.deepEqual(
            profile.history.map((e) => e.body.kind),
            ["unport", "port", "port", "segment"],
        );
        assert.deepEqual(
            profile.history.map((e) => e.current),
            [false, false, false, true],
        );
        assert.deepEqual(profile.history[1].changed, ["votes"]);
        assert.deepEqual(
            profile.current.map((e) => e.kind),
            ["segment"],
        );
        b.observe("port", user, port);
        assert.deepEqual(b.profile(user, 1).contributionOrigins, [a.url, b.url]);
        b.policy(a.url, "blocked");
        assert.deepEqual(b.profile(user, 999).contributionOrigins, [b.url]);
    } finally {
        a.db.close();
        b.db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("HTTP authentication, deterministic migration, replay and local authorization", async () => {
    const express = require("express"),
        { install } = require("./http.cjs");
    const dir = mkdtempSync(join(tmpdir(), "bsb-auth-"));
    const j = new Journal(join(dir, "client"), "https://client.example"),
        url = "https://bsb.wuyuan.dev",
        app = express();
    app.use(express.json());
    const secret = "legacy-secret-used-only-in-tests-0001",
        stop = install(app, {
            url,
            dir: join(dir, "server"),
            legacy: async (s) => hash(s),
            adminToken: "operator",
            scan: async () => {},
            localBan: async () => false,
        });
    app.post("/api/skipSegments", (req, res) => res.json({ user: res.locals.federationUser }));
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const post = (path, body, extra = {}) =>
        fetch(`http://127.0.0.1:${server.address().port}` + path, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...extra },
            body: JSON.stringify(body),
        });
    const signed = (path, body) => {
        const data = { origin: url, method: "POST", path, body, key: j.pub, time: Date.now(), nonce: require("crypto").randomUUID() };
        return {
            "X-BSB-Auth": Buffer.from(JSON.stringify({ ...data, body: undefined, sig: signature(j.key, "request", data) })).toString(
                "base64url",
            ),
        };
    };
    try {
        const path = "/api/federation/auth",
            auth = signed(path, {});
        assert.equal((await (await post(path, {}, auth)).json()).user, account(j.pub));
        assert.equal((await post(path, {}, auth)).status, 400);
        const { deriveLegacyKey, sign } = await import("../../site/federationKey.js");
        const user = hash(secret),
            pair = await deriveLegacyKey(secret);
        assert.equal(pair.key, "4aa339bcaa47a971c81fa6b109b2e1b3c82e496f3760f89a432d54428178e9bc");
        const recovered = await deriveLegacyKey(secret);
        assert.equal(await sign(pair, "test", {}), await sign(recovered, "test", {}));
        assert.notEqual((await deriveLegacyKey(secret + "2")).key, pair.key);
        for (const response of await Promise.all([post(path, { s: secret }), post(path, { s: secret, key: j.pub })])) {
            assert.deepEqual(await response.json(), { user, key: pair.key });
        }
        assert.equal((await post("/api/federation/link", { s: secret, key: j.pub })).status, 410);
        assert.equal((await (await post(path, {}, signed(path, {}))).json()).user, account(j.pub));
        const submit = "/api/skipSegments";
        async function submitSigned() {
            const data = {
                origin: url,
                method: "POST",
                path: submit,
                body: {},
                key: pair.key,
                time: Date.now(),
                nonce: crypto.randomUUID(),
            };
            const sig = await sign(recovered, "request", data);
            return post(submit, {}, { "X-BSB-Auth": Buffer.from(JSON.stringify({ ...data, sig })).toString("base64url") });
        }
        assert.equal((await (await submitSigned()).json()).user, user);
        assert.equal(
            (
                await post(
                    "/api/federation/admin/permissions",
                    { user, allow: false, action: "submit" },
                    { Authorization: "Bearer operator" },
                )
            ).status,
            200,
        );
        assert.equal((await submitSigned()).status, 403);
    } finally {
        stop();
        await new Promise((resolve) => server.close(resolve));
        j.db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
