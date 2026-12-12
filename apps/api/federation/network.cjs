const { check, origin, valid, hex } = require("./journal.cjs");
const prefix = "/api/federation";
async function sync(j, url, read) {
    if (j.blocked().has(url)) return;
    const { body: b, sig } = await read(url, prefix + "/node", 65536);
    const peer = j.db.prepare("SELECT * FROM peers WHERE url=?").get(url);
    check(
        b.v === 1 && b.url === url && hex.test(b.key) && (!peer.key || peer.key === b.key) && valid(b.key, "node", b, sig),
        "peer signature or pin mismatch",
    );
    check(
        Number.isSafeInteger(b.height) &&
            b.height >= j.last(url).seq &&
            Number.isSafeInteger(b.rev) &&
            b.rev >= peer.rev &&
            Array.isArray(b.blocks) &&
            b.blocks.length <= 128 &&
            Array.isArray(b.peers) &&
            b.peers.length <= 64,
        "invalid peer descriptor",
    );
    b.blocks.forEach(origin);
    b.peers.forEach(origin);
    check(!peer.key || b.rev !== peer.rev || JSON.stringify(b.blocks) === peer.blocks, "conflicting policy revision");
    j.db.prepare("UPDATE peers SET key=?,blocks=?,rev=? WHERE url=?").run(b.key, JSON.stringify(b.blocks), b.rev, url);
    for (const hint of b.peers) j.discover(hint);
    for (let i = 0; i < 8; i++) {
        const cursor = j.last(url).seq;
        if (cursor >= b.height || j.blocked().has(url)) break;
        const page = await read(url, prefix + "/feed?after=" + cursor, 512 * 1024);
        check(Array.isArray(page) && page.length > 0 && page.length <= 96, "invalid page");
        j.receive(url, b.key, page);
    }
    j.db.prepare("UPDATE peers SET error=NULL WHERE url=?").run(url);
}
function start(j) {
    let running = false;
    async function tick() {
        if (running) return;
        running = true;
        try {
            const { readPeer } = await import("./transport.mjs");
            for (const p of j.peers()) {
                if (j.blocked().has(p.url)) continue;
                try {
                    await sync(j, p.url, readPeer);
                    if (p.url === "https://bsb.wuyuan.dev" && j.url !== p.url)
                        await readPeer(p.url, prefix + "/announce", 8192, j.descriptor());
                } catch {
                    j.db.prepare("UPDATE peers SET error='sync failed' WHERE url=?").run(p.url);
                }
            }
        } finally {
            running = false;
        }
    }
    const timer = setInterval(() => void tick().catch(() => {}), 60000);
    timer.unref();
    void tick().catch(() => {});
    return () => clearInterval(timer);
}
module.exports = { sync, start, prefix };
