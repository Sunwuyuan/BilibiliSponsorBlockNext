const { DatabaseSync } = require("node:sqlite");
const { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const official = "https://bsb.wuyuan.dev";
const hex = /^[0-9a-f]{64}$/;
function check(ok, message) {
    if (!ok) throw new Error(message);
}
function origin(value) {
    const u = new URL(value);
    check(u.origin === value && u.protocol === "https:" && !u.port && /^[a-z0-9.-]+$/.test(u.hostname), "HTTPS origin required");
    return value;
}
function canonical(x) {
    if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
    if (x !== null && typeof x === "object")
        return (
            "{" +
            Object.keys(x)
                .sort()
                .map((k) => JSON.stringify(k) + ":" + canonical(x[k]))
                .join(",") +
            "}"
        );
    return JSON.stringify(x);
}
const hash = (s) => createHash("sha256").update(s).digest("hex");
const account = (key) => hash("BSB/decentration/account/v1\0" + key);
const message = (type, data) => Buffer.from("bsb-federation/1/" + type + "\0" + canonical(data));
const signature = (key, type, data) => sign(null, message(type, data), key).toString("hex");
function valid(key, type, data, sig) {
    if (typeof key !== "string" || !hex.test(key) || typeof sig !== "string" || !/^[a-f0-9]{128}$/.test(sig)) return false;
    const publicKey = createPublicKey({ key: Buffer.from("302a300506032b6570032100" + key, "hex"), format: "der", type: "spki" });
    return verify(null, message(type, data), publicKey, Buffer.from(sig, "hex"));
}
const kinds = new Set(["link", "derived", "segment", "withdraw", "name", "port", "unport"]);
function objectId(kind, user, data) {
    if (kind === "name") return "name/" + user;
    return (kind === "port" || kind === "unport" ? "port/" : "segment/") + data.uuid;
}
function validateData(b) {
    check(kinds.has(b.kind) && (hex.test(b.user) || b.user === "PORT") && b.data && typeof b.data === "object", "invalid operation");
    const d = b.data;
    if (b.kind === "link" || b.kind === "derived") {
        check(
            Object.keys(d).sort().join(",") === "acceptance,key" &&
                valid(d.key, b.kind, { origin: b.origin, user: b.user, key: d.key }, d.acceptance),
            "invalid link signature",
        );
    } else if (b.kind === "name") {
        check(Object.keys(d).join(",") === "name" && typeof d.name === "string" && d.name.length <= 128, "invalid public name");
    } else {
        check(typeof d.uuid === "string" && /^[\w-]{1,128}$/.test(d.uuid), "invalid UUID");
        if (b.kind === "withdraw" || b.kind === "unport") check(Object.keys(d).length === 1, "invalid withdrawal");
        else if (b.kind === "port")
            check(
                Object.keys(d).sort().join(",") === "cid,uuid,video,votes,youtube" &&
                    /^BV[0-9A-Za-z]{10}$/.test(d.video) &&
                    /^[A-Za-z0-9_-]{11}$/.test(d.youtube) &&
                    typeof d.cid === "string" &&
                    /^\d{0,32}$/.test(d.cid) &&
                    Number.isSafeInteger(d.votes),
                "invalid YouTube association",
            );
        else
            check(
                Object.keys(d).sort().join(",") === "action,category,cid,end,start,uuid,video,votes" &&
                    typeof d.video === "string" &&
                    d.video.length <= 128 &&
                    typeof d.cid === "string" &&
                    d.cid.length <= 32 &&
                    typeof d.category === "string" &&
                    d.category.length <= 64 &&
                    typeof d.action === "string" &&
                    d.action.length <= 32 &&
                    Number.isFinite(d.start) &&
                    Number.isFinite(d.end) &&
                    Number.isSafeInteger(d.votes),
                "invalid public segment",
            );
    }
}
class Journal {
    constructor(dir, url, localOnly = false) {
        if (localOnly) {
            const local = new URL(url);
            check(
                local.origin === url && local.protocol === "http:" && ["127.0.0.1", "localhost"].includes(local.hostname),
                "loopback origin required",
            );
        }
        this.url = localOnly ? url : origin(url);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const pem = path.join(dir, "node.pem");
        if (!fs.existsSync(pem))
            fs.writeFileSync(pem, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), {
                flag: "wx",
                mode: 0o600,
            });
        this.key = createPrivateKey(fs.readFileSync(pem));
        this.pub = createPublicKey(this.key).export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
        this.db = new DatabaseSync(path.join(dir, "journal.sqlite"));
        this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY, origin TEXT, seq INTEGER, id TEXT UNIQUE, user TEXT, kind TEXT, raw TEXT, UNIQUE(origin,seq));
          CREATE INDEX IF NOT EXISTS user_history ON events(user,n);
          CREATE INDEX IF NOT EXISTS object_history ON events(origin,json_extract(raw,'$.body.data.uuid'),seq) WHERE kind IN ('segment','withdraw','port','unport');
          CREATE TABLE IF NOT EXISTS peers(url TEXT PRIMARY KEY,key TEXT,mode TEXT DEFAULT 'normal',blocks TEXT DEFAULT '[]',rev INTEGER DEFAULT 0,error TEXT);
          DROP TABLE IF EXISTS links;
          DROP TABLE IF EXISTS tickets;
          CREATE TABLE IF NOT EXISTS derived_links(origin TEXT, key TEXT, user TEXT, native TEXT, seq INTEGER, PRIMARY KEY(origin,key), UNIQUE(origin,user));
          CREATE TABLE IF NOT EXISTS objects(origin TEXT,object TEXT,user TEXT,digest TEXT,seq INTEGER,PRIMARY KEY(origin,object));
          CREATE INDEX IF NOT EXISTS object_event ON objects(origin,seq); CREATE INDEX IF NOT EXISTS object_users ON objects(user); CREATE TABLE IF NOT EXISTS applied_changes(id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT); CREATE TABLE IF NOT EXISTS nonces(key TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(key,nonce));`);
        if (!localOnly && url !== official) {
            this.db.prepare("INSERT OR IGNORE INTO peers(url,mode) VALUES(?,'trusted')").run(official);
        }
    }
    transaction(fn) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const r = fn();
            this.db.exec("COMMIT");
            return r;
        } catch (e) {
            this.db.exec("ROLLBACK");
            throw e;
        }
    }
    setting(k) {
        return this.db.prepare("SELECT v FROM settings WHERE k=?").get(k)?.v;
    }
    set(k, v) {
        this.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(k, v);
    }
    discover(url) {
        origin(url);
        if (url === this.url) return;
        if (this.db.prepare("SELECT COUNT(*) AS n FROM peers").get().n < 128)
            this.db.prepare("INSERT OR IGNORE INTO peers(url) VALUES(?)").run(url);
    }
    peers() {
        return this.db.prepare("SELECT * FROM peers ORDER BY url").all();
    }
    blocked() {
        const out = new Set();
        for (const p of this.peers()) {
            if (p.mode === "blocked") out.add(p.url);
            if (p.mode === "trusted" && p.key) for (const url of JSON.parse(p.blocks)) out.add(url);
        }
        out.delete(this.url);
        return out;
    }
    policy(url, mode) {
        origin(url);
        check(url !== this.url && ["blocked", "trusted", "normal"].includes(mode), "invalid policy");
        this.transaction(() => {
            this.db.prepare("INSERT INTO peers(url,mode) VALUES(?,?) ON CONFLICT(url) DO UPDATE SET mode=excluded.mode").run(url, mode);
            this.set("policyRev", String(Number(this.setting("policyRev") || 0) + 1));
        });
    }
    last(url) {
        return this.db.prepare("SELECT seq,id FROM events WHERE origin=? ORDER BY seq DESC LIMIT 1").get(url) || { seq: 0, id: null };
    }
    descriptor() {
        const peers = this.peers(),
            blocked = this.blocked();
        const body = {
            v: 1,
            url: this.url,
            key: this.pub,
            height: this.last(this.url).seq,
            rev: Number(this.setting("policyRev") || 0),
            blocks: peers.filter((p) => p.mode === "blocked").map((p) => p.url),
            peers: peers
                .filter((p) => p.key && !blocked.has(p.url))
                .map((p) => p.url)
                .slice(0, 64),
        };
        return { body, sig: signature(this.key, "node", body) };
    }
    append(kind, user, data) {
        const last = this.last(this.url),
            body = { origin: this.url, key: this.pub, seq: last.seq + 1, prev: last.id, at: Date.now(), kind, user, data };
        validateData(body);
        const e = { body, sig: signature(this.key, "operation", body) };
        this.insert(e);
        return e;
    }
    insert(e) {
        const b = e.body,
            raw = canonical(e),
            id = hash(raw);
        this.db
            .prepare("INSERT INTO events(origin,seq,id,user,kind,raw) VALUES(?,?,?,?,?,?)")
            .run(b.origin, b.seq, id, b.user, b.kind, raw);
        if (b.kind === "derived") {
            this.db.prepare("INSERT INTO derived_links VALUES(?,?,?,?,?)").run(b.origin, b.data.key, b.user, account(b.data.key), b.seq);
        } else if (b.kind !== "link")
            this.db
                .prepare("INSERT OR REPLACE INTO objects VALUES(?,?,?,?,?)")
                .run(b.origin, objectId(b.kind, b.user, b.data), b.user, hash(canonical(b.data)), b.seq);
    }
    observe(kind, user, data) {
        const obj = objectId(kind, user, data);
        const state = this.db.prepare("SELECT digest,user FROM objects WHERE origin=? AND object=?").get(this.url, obj);
        if ((!state && (kind === "withdraw" || kind === "unport")) || (state?.digest === hash(canonical(data)) && state.user === user))
            return;
        this.append(kind, user, data);
    }
    receive(url, key, events) {
        check(!this.blocked().has(url), "blocked origin");
        this.transaction(() => {
            let prev = this.last(url);
            for (const e of events) {
                const b = e.body;
                check(
                    b.origin === url &&
                        b.key === key &&
                        b.seq === prev.seq + 1 &&
                        b.prev === prev.id &&
                        Number.isSafeInteger(b.at) &&
                        valid(key, "operation", b, e.sig),
                    "invalid operation chain",
                );
                validateData(b);
                this.insert(e);
                prev = { seq: b.seq, id: hash(canonical(e)) };
            }
        });
    }
    binding(key) {
        const records = this.db.prepare("SELECT origin,user FROM derived_links WHERE key=?").all(key);
        const local = records.find((r) => r.origin === this.url);
        if (local) return local.user;
        const blocked = this.blocked();
        const trusted = new Set(
            this.peers()
                .filter((p) => p.mode === "trusted" && !blocked.has(p.url))
                .map((p) => p.url),
        );
        const users = new Set(records.filter((r) => trusted.has(r.origin)).map((r) => r.user));
        check(users.size <= 1, "conflicting trusted bindings");
        return [...users][0] || account(key);
    }
    recordDerived(user, key, acceptance) {
        return this.transaction(() => {
            const old = this.db.prepare("SELECT key,seq FROM derived_links WHERE origin=? AND user=?").get(this.url, user);
            if (old) {
                check(old.key === key, "inconsistent derived key");
                return old.seq;
            }
            return this.append("derived", user, { key, acceptance }).body.seq;
        });
    }
    feed(after) {
        return this.db
            .prepare("SELECT raw FROM events WHERE origin=? AND seq>? ORDER BY seq LIMIT 96")
            .all(this.url, after)
            .map((r) => JSON.parse(r.raw));
    }
    profile(id, before, beforeCurrent = Number.MAX_SAFE_INTEGER) {
        const blocked = this.blocked(),
            accepted = this.peers()
                .filter((p) => p.mode === "trusted" && !blocked.has(p.url))
                .map((p) => p.url)
                .concat(this.url);
        const marks = accepted.map(() => "?").join(",");
        const bindings = this.db
            .prepare(
                `SELECT origin,key,user,seq FROM derived_links WHERE (user=? OR key=? OR native=?) AND origin IN (${marks}) ORDER BY origin,key LIMIT 128`,
            )
            .all(id, id, id, ...accepted);
        const ids = [...new Set([id, ...(hex.test(id) ? [account(id)] : []), ...bindings.flatMap((b) => [b.user, account(b.key)])])];
        const blockedList = [...blocked];
        const activityOrigins = this.db
            .prepare(`SELECT DISTINCT origin FROM events WHERE user IN (${ids.map(() => "?")}) ORDER BY origin`)
            .all(...ids)
            .map((r) => r.origin)
            .filter((o) => !blocked.has(o));
        const latestName = this.db
            .prepare(
                `SELECT e.raw FROM objects o JOIN events e ON e.origin=o.origin AND e.seq=o.seq WHERE o.user IN (${ids.map(() => "?")}) AND e.kind='name' AND o.origin IN (${marks}) ORDER BY json_extract(e.raw,'$.body.at') DESC,e.origin,e.seq DESC LIMIT 1`,
            )
            .get(...ids, ...accepted);
        const contributionOrigins = this.db
            .prepare(
                `SELECT DISTINCT origin FROM events WHERE user IN (${ids.map(() => "?")}) AND kind IN ('segment','port') ORDER BY origin`,
            )
            .all(...ids)
            .map((r) => r.origin)
            .filter((url) => !blocked.has(url));
        const rows = this.db
            .prepare(
                `SELECT e.n,e.raw,o.seq AS currentSeq FROM events e LEFT JOIN objects o ON o.origin=e.origin AND o.seq=e.seq WHERE e.n<? AND e.user IN (${ids.map(() => "?")}) ${blockedList.length ? "AND e.origin NOT IN (" + blockedList.map(() => "?") + ")" : ""} ORDER BY e.n DESC LIMIT 51`,
            )
            .all(before, ...ids, ...blockedList);
        const states = this.db
            .prepare(
                `SELECT e.n,e.raw FROM objects o JOIN events e ON e.origin=o.origin AND e.seq=o.seq WHERE e.n<? AND o.user IN (${ids.map(() => "?")}) AND e.kind IN ('segment','name','port') ${blockedList.length ? "AND o.origin NOT IN (" + blockedList.map(() => "?") + ")" : ""} ORDER BY e.n DESC LIMIT 51`,
            )
            .all(beforeCurrent, ...ids, ...blockedList);
        const prior = this.db.prepare(
            `SELECT raw FROM events WHERE origin=? AND json_extract(raw,'$.body.data.uuid')=? AND seq<? AND kind IN ('segment','withdraw','port','unport') AND kind IN (?,?) ORDER BY seq DESC LIMIT 1`,
        );
        const history = rows.slice(0, 50).map((row) => {
            const event = { cursor: row.n, ...JSON.parse(row.raw) },
                b = event.body;
            event.current = row.currentSeq !== null && ["segment", "port", "name"].includes(b.kind);
            if (b.kind === "segment" || b.kind === "port") {
                const previous = prior.get(b.origin, b.data.uuid, b.seq, b.kind, b.kind === "port" ? "unport" : "withdraw");
                if (previous) {
                    const body = JSON.parse(previous.raw).body;
                    if (body.kind === b.kind && body.user === b.user)
                        event.changed = Object.keys(b.data).filter((k) => body.data[k] !== b.data[k]);
                }
            }
            return event;
        });
        return {
            id,
            nativeAccount: hex.test(id) ? account(id) : null,
            bindings,
            contributionOrigins,
            activityOrigins,
            nameRecord: latestName ? JSON.parse(latestName.raw).body : null,
            current: states.slice(0, 50).map((r) => JSON.parse(r.raw).body),
            nextCurrent: states.length > 50 ? states[49].n : null,
            history,
            next: rows.length > 50 ? rows[49].n : null,
        };
    }
}
module.exports = { Journal, official, origin, hex, hash, canonical, signature, valid, account, check };
