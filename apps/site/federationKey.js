const enc = new TextEncoder();
const hex = (data) => Array.from(new Uint8Array(data), (n) => n.toString(16).padStart(2, "0")).join("");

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

export async function importSeedHex(seedHex) {
    const cleaned = String(seedHex || "")
        .trim()
        .toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleaned)) {
        throw Error("请输入有效的 64 位十六进制 Ed25519 私钥。");
    }
    const seedBytes = Uint8Array.from(cleaned.match(/../g), (b) => parseInt(b, 16));
    const der = new Uint8Array(48);
    der.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
    der.set(seedBytes, 16);
    const imported = await crypto.subtle.importKey("pkcs8", der, "Ed25519", true, ["sign"]);
    const { x } = await crypto.subtle.exportKey("jwk", imported);
    const key = hex(Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    const privateKey = await crypto.subtle.importKey("pkcs8", der, "Ed25519", false, ["sign"]);
    return { key, privateKey, seedHex: cleaned };
}

export async function deriveAccountId(publicKey) {
    if (!/^[0-9a-f]{64}$/.test(publicKey)) return "";
    const digest = await crypto.subtle.digest("SHA-256", enc.encode("BSB/decentration/account/v1\0" + publicKey));
    return hex(digest);
}

export async function deriveLegacyKey(secret) {
    const material = await crypto.subtle.importKey("raw", enc.encode(secret), "PBKDF2", false, ["deriveBits"]);
    const seed = await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: enc.encode("bsb-federation/legacy-key/v1"), iterations: 210000 },
        material,
        256,
    );
    return importSeedHex(hex(seed));
}

export async function sign(pair, domain, data) {
    return hex(await crypto.subtle.sign("Ed25519", pair.privateKey, enc.encode("bsb-federation/1/" + domain + "\0" + canonical(data))));
}

export async function buildRequestAuthHeader(pair, origin, method, path, body = {}) {
    const proof = { key: pair.key, time: Date.now(), nonce: crypto.randomUUID() };
    const sig = await sign(pair, "request", { ...proof, origin, method: method.toUpperCase(), path, body });
    return btoa(JSON.stringify({ ...proof, sig }))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
}
