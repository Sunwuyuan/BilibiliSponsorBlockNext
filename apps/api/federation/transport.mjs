import https from "node:https";
import { resolve4 } from "node:dns/promises";
import { BlockList } from "node:net";
import journal from "./journal.cjs";
const { check, origin } = journal;
const maxEvent = 512 * 1024;
const reserved = new BlockList();
for (const [addr, bits] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 3],
])
    reserved.addSubnet(addr, bits);
export async function readPeer(url, path, limit = maxEvent, post) {
    const host = new URL(origin(url)).hostname;
    const ips = await resolve4(host);
    check(ips.length && ips.every((x) => !reserved.check(x)), "non-public peer address");
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                hostname: ips[0],
                servername: host,
                headers: { Host: host, "Content-Type": "application/json" },
                method: post ? "POST" : "GET",
                path,
                agent: false,
                signal: AbortSignal.timeout(15000),
            },
            (res) => {
                if (res.statusCode !== 200) {
                    req.destroy();
                    reject(new Error("HTTP " + res.statusCode));
                    return;
                }
                let size = 0;
                const chunks = [];
                res.on("data", (chunk) => {
                    size += chunk.length;
                    if (size > limit) req.destroy(new Error("reply too large"));
                    else chunks.push(chunk);
                });
                res.on("error", reject);
                res.on("end", () => {
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks)));
                    } catch (e) {
                        reject(e);
                    }
                });
            },
        );
        req.on("error", reject);
        req.end(post ? JSON.stringify(post) : undefined);
    });
}
