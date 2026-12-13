const { pbkdf2, createPrivateKey, createPublicKey, timingSafeEqual } = require("node:crypto");
const { Journal, check, official, origin, hash, signature, valid, hex, account } = require("./journal.cjs");
const { prefix, start } = require("./network.cjs");
const writeActions = new Map([
    ["/api/skipsegments", "submit"],
    ["/api/portvideo", "submit"],
    ["/api/voteonsponsortime", "vote"],
    ["/api/voteport", "vote"],
    ["/api/setusername", "name"],
]);
const deriveBits = require("node:util").promisify(pbkdf2);
const maxAge = 120000;
function install(router, { url, dir, legacy, adminToken, scan, localBan, minLength = 30, localOnly = false, categoryActions = {} }) {
    const j = new Journal(dir, url, localOnly),
        db = j.db;
    db.exec(`CREATE TABLE IF NOT EXISTS denied(user TEXT,action TEXT,PRIMARY KEY(user,action));`);
    function deny(user, action) {
        return !!db.prepare("SELECT 1 FROM denied WHERE user=? AND action=?").get(user, action);
    }
    function signed(req) {
        const raw = req.get("X-BSB-Auth");
        check(typeof raw === "string" && raw.length <= 2048, "signed request required");
        const { key, time, nonce, sig } = JSON.parse(Buffer.from(raw, "base64url").toString());
        check(
            Number.isSafeInteger(time) &&
                Math.abs(Date.now() - time) <= maxAge &&
                typeof nonce === "string" &&
                /^[A-Za-z0-9_-]{22,64}$/.test(nonce),
            "expired or invalid signature",
        );
        check(
            valid(key, "request", { origin: url, method: req.method, path: req.originalUrl, body: req.body || {}, key, time, nonce }, sig),
            "invalid request signature",
        );
        db.prepare("DELETE FROM nonces WHERE expires<?").run(Date.now());
        check(db.prepare("INSERT OR IGNORE INTO nonces VALUES(?,?,?)").run(key, nonce, time + maxAge).changes, "request already used");
        return { key, user: j.binding(key) };
    }
    async function bySecret(s) {
        check(typeof s === "string" && s.length >= minLength && Buffer.byteLength(s) <= 1024, "invalid credential");
        return legacy(s);
    }
    const admin = (req) => {
        const bearer = req.get("Authorization") || "";
        if (adminToken && timingSafeEqual(Buffer.from(hash(bearer)), Buffer.from(hash("Bearer " + adminToken)))) return true;
        return false;
    };
    const handler = (fn) => async (req, res) => {
        res.set("Cache-Control", "no-store");
        try {
            await fn(req, res);
        } catch {
            if (!res.headersSent) res.status(400).json({ error: "Invalid request, credentials, or conflicting registration" });
        }
    };
    router.get(
        prefix + "/node",
        handler((_req, res) => res.json(j.descriptor())),
    );
    router.get(
        prefix + "/servers",
        handler((req, res) => {
            const blocked = j.blocked();
            let peers = [{ url, local: true, key: j.pub }, ...j.peers().filter((p) => !blocked.has(p.url))];
            const paged = req.query.page !== undefined;
            let total, page;
            if (paged) {
                const query = String(req.query.q || "")
                    .trim()
                    .toLowerCase();
                const size = Number(req.query.size || 25);
                check([10, 25, 50].includes(size), "invalid page size");
                page = Number(req.query.page);
                check(Number.isSafeInteger(page) && page > 0, "invalid page");
                peers = peers.filter(
                    (p) =>
                        (!req.query.origin || p.url === req.query.origin) &&
                        (p.url.toLowerCase().includes(query) || p.key?.toLowerCase().includes(query)),
                );
                total = peers.length;
                page = Math.min(page, Math.max(1, Math.ceil(total / size)));
                peers = peers.slice((page - 1) * size, page * size);
            }
            const items = peers.map((p) =>
                p.local
                    ? { ...p, height: j.last(url).seq, error: j.setting("scanError") || null }
                    : {
                          url: p.url,
                          key: p.key,
                          height: j.last(p.url).seq,
                          remoteHeight: j.setting("remoteHeight:" + p.url) ?? null,
                          lastPull: j.setting("lastPull:" + p.url) || null,
                          pulling: network?.pulling(p.url) || false,
                          error: p.error,
                      },
            );
            res.json(paged ? { items, total, page } : items);
        }),
    );
    router.get(
        prefix + "/report",
        handler(async (req, res) => {
            const { server, path } = req.query;
            check(
                !localOnly && typeof server === "string" && !j.blocked().has(server) && j.peers().some((p) => p.url === server && p.key),
                "unknown server",
            );
            check(typeof path === "string" && path.length <= 4096 && path.startsWith("/"), "invalid report");
            const target = new URL(path, server);
            check(
                target.origin === server &&
                    /^\/(?:browser\/?|stats\/?|stats\/overview\/?|(?:userid|uuid|video)\/[\w-]{1,128}\/?)?$/.test(target.pathname),
                "invalid report path",
            );
            const { readPeer } = await import("./transport.mjs");
            try {
                const report = await readPeer(server, "/api/site" + target.pathname + target.search);
                res.json(report);
            } catch (err) {
                res.status(err.message === "HTTP 404" ? 404 : 502).json({ error: "report unavailable" });
            }
        }),
    );
    router.get(
        prefix + "/feed",
        handler((req, res) => {
            const n = Number(req.query.after || 0);
            check(Number.isSafeInteger(n) && n >= 0, "cursor");
            res.json(j.feed(n));
        }),
    );
    router.post(
        prefix + "/announce",
        handler((req, res) => {
            const { body, sig } = req.body;
            check(body.v === 1 && hex.test(body.key) && valid(body.key, "node", body, sig) && !j.blocked().has(body.url), "descriptor");
            j.discover(body.url);
            res.json({ ok: true });
        }),
    );
    router.post(
        prefix + "/auth",
        handler(async (req, res) => {
            if (req.get("X-BSB-Auth")) return res.json(signed(req));
            const secret = req.body.s,
                user = await bySecret(secret);
            const seed = await deriveBits(secret, "bsb-federation/legacy-key/v1", 210000, 32, "sha256");
            const privateKey = createPrivateKey({
                key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
                format: "der",
                type: "pkcs8",
            });
            const key = createPublicKey(privateKey).export({ format: "jwk" }).x;
            const publicHex = Buffer.from(key, "base64url").toString("hex");
            const acceptance = signature(privateKey, "derived", { origin: url, user, key: publicHex });
            j.recordDerived(user, publicHex, acceptance);
            res.json({ user, key: publicHex });
        }),
    );
    router.post(prefix + "/link", (_req, res) => res.status(410).json({ error: "use_legacy_auth" }));
    router.get(
        prefix + "/users/:id",
        handler(async (req, res) => {
            const id = req.params.id;
            check(hex.test(id) || id === "PORT", "public ID");
            const before = Number(req.query.before || Number.MAX_SAFE_INTEGER);
            check(Number.isSafeInteger(before) && before > 0, "cursor");
            const beforeCurrent = Number(req.query.beforeCurrent || Number.MAX_SAFE_INTEGER);
            check(Number.isSafeInteger(beforeCurrent) && beforeCurrent > 0, "cursor");
            const view = j.profile(id, before, beforeCurrent);
            const bans = new Map();
            for (const e of view.history) {
                if (!bans.has(e.body.user)) bans.set(e.body.user, await localBan(e.body.user));
                e.allowed = !bans.get(e.body.user) && !deny(e.body.user, e.body.kind === "name" ? "name" : "submit");
            }
            const selected = [];
            for (const b of view.current) {
                if (!bans.has(b.user)) bans.set(b.user, await localBan(b.user));
                if (!bans.get(b.user) && !deny(b.user, b.kind === "name" ? "name" : "submit")) selected.push(b);
            }
            const { nameRecord, ...profile } = view;
            const username =
                nameRecord && !deny(nameRecord.user, "name") && !(await localBan(nameRecord.user)) ? nameRecord.data.name : null;
            res.json({ ...profile, username, current: selected, categoryActions });
        }),
    );
    router.use(prefix + "/admin", (req, res, next) => {
        res.set("Cache-Control", "no-store");
        if (!admin(req)) return res.status(403).json({ error: "operator token required" });
        next();
    });
    router.use(prefix + "/admin", (req, res, next) => {
        for (const k of ["peersPage", "blockedPage", "rulesPage"]) {
            if (req.query[k] !== undefined && (typeof req.query[k] !== "string" || !/^[1-9][0-9]{0,8}$/.test(req.query[k])))
                return res.status(400).json({ error: "invalid page" });
        }
        next();
    });
    function adminState(req) {
        const peers = j.peers(),
            blocked = j.blocked(),
            pagination = {};
        function windowFor(name, total) {
            if (req.query[name + "Page"] === undefined) return { offset: 0, limit: total };
            const pages = Math.max(1, Math.ceil(total / 25)),
                page = Math.min(Number(req.query[name + "Page"]), pages);
            pagination[name] = { page, pages, total };
            return { offset: (page - 1) * 25, limit: 25 };
        }
        function list(name, rows) {
            const { offset, limit } = windowFor(name, rows.length);
            return rows.slice(offset, offset + limit);
        }
        const { offset, limit } = windowFor("rules", db.prepare("SELECT COUNT(*) AS n FROM denied").get().n);
        return {
            self: url,
            networkEnabled: !localOnly,
            scanError: j.setting("scanError") || null,
            pagination,
            peers: list("peers", peers).map((p) => ({
                url: p.url,
                key: p.key,
                mode: p.mode,
                blocks: JSON.parse(p.blocks),
                blocked: blocked.has(p.url),
                height: j.last(p.url).seq,
                remoteHeight: j.setting("remoteHeight:" + p.url) == null ? null : Number(j.setting("remoteHeight:" + p.url)),
                lastPull: j.setting("lastPull:" + p.url) || null,
                pulling: network?.pulling(p.url) || false,
                announceError: j.setting("announceError:" + p.url) || null,
                error: p.error,
            })),
            blocked: list("blocked", [...blocked].sort()),
            rules: db.prepare("SELECT user,action FROM denied ORDER BY user,action LIMIT ? OFFSET ?").all(limit, offset),
        };
    }
    router.get(
        prefix + "/admin",
        handler((req, res) => res.json(adminState(req))),
    );
    router.post(
        prefix + "/admin/sync",
        handler((req, res) => {
            const peer = req.body?.url;
            if (!network || !j.peers().some((p) => p.url === peer) || j.blocked().has(peer))
                return res.status(409).json({ error: "peer unavailable for synchronization" });
            void network.pull(peer);
            res.status(202).json(adminState(req));
        }),
    );
    router.post(
        prefix + "/admin/peers",
        handler((req, res) => {
            j.policy(req.body.url, req.body.mode);
            res.json(adminState(req));
        }),
    );
    router.post(
        prefix + "/admin/permissions",
        handler((req, res) => {
            const { user, action, allow } = req.body;
            check(hex.test(user) && ["submit", "vote", "name"].includes(action) && typeof allow === "boolean", "rule");
            if (allow) db.prepare("DELETE FROM denied WHERE user=? AND action=?").run(user, action);
            else db.prepare("INSERT OR IGNORE INTO denied VALUES(?,?)").run(user, action);
            res.json(adminState(req));
        }),
    );
    router.use(async (req, res, next) => {
        const kind = writeActions.get(req.path.replace(/\/$/, "").toLowerCase()),
            auth = req.get("X-BSB-Auth");
        if (!kind || !(req.method === "POST" || (kind === "vote" && req.method === "GET"))) return next();
        try {
            if (auth) {
                check(
                    req.method === "POST" && !req.query.adminUserID && req.query.userID === undefined && req.body?.userID === undefined,
                    "ambiguous principal",
                );
                const { user } = signed(req);
                res.locals.federationUser = user;
                if (deny(user, kind)) return res.sendStatus(403);
            } else if (db.prepare("SELECT 1 FROM denied WHERE action=? LIMIT 1").get(kind)) {
                const s = req.query.userID || req.body?.userID;
                if (typeof s === "string" && deny(await bySecret(s), kind)) return res.sendStatus(403);
            }
            next();
        } catch {
            return res.status(401).json({ error: "invalid or replayed authentication" });
        }
    });
    const network = localOnly ? null : start(j);
    let busy = false;
    const step = async () => {
        if (busy) return;
        busy = true;
        try {
            await scan(j);
            if (j.setting("scanError")) j.set("scanError", "");
        } catch {
            j.set("scanError", "public data scan failed");
        } finally {
            busy = false;
        }
    };
    const timer = setInterval(step, 5000);
    timer.unref();
    void step();
    return () => {
        clearInterval(timer);
        network?.stop();
    };
}
module.exports = { install };
