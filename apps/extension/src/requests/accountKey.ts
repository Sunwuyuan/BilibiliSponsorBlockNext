const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer | Uint8Array) =>
    Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) =>
        b.toString(16).padStart(2, "0"),
    ).join("");

export function generateRandomSeed(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return hex(bytes);
}

export function isSecureSigningOrigin(address: string): boolean {
    try {
        const url = new URL(address);
        return (
            url.protocol === "https:" ||
            (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        );
    } catch {
        return false;
    }
}

export async function importSeed(seed: string) {
    if (!/^[a-f\d]{64}$/i.test(seed)) throw Error(chrome.i18n.getMessage("accountSeedInvalid"));
    const normalized = seed.toLowerCase();
    const der = Uint8Array.from(("302e020100300506032b657004220420" + normalized).match(/../g), (b) => parseInt(b, 16));
    const imported = await crypto.subtle.importKey("pkcs8", der, "Ed25519", true, ["sign"]);
    const { x } = await crypto.subtle.exportKey("jwk", imported);
    const key = hex(Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer);
    const privateKey = await crypto.subtle.importKey("pkcs8", der, "Ed25519", false, ["sign"]);
    return { key, privateKey };
}

export async function legacySeed(id: string): Promise<string> {
    const material = await crypto.subtle.importKey("raw", encoder.encode(id), "PBKDF2", false, ["deriveBits"]);
    return hex(
        await crypto.subtle.deriveBits(
            {
                name: "PBKDF2",
                hash: "SHA-256",
                iterations: 210000,
                salt: encoder.encode("bsb-federation/legacy-key/v1"),
            },
            material,
            256,
        ),
    );
}

async function keyStore<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("bsb-account-keys", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("signers");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction("signers", mode);
            const op = operation(tx.objectStore("signers"));
            tx.oncomplete = () => resolve(op.result);
            tx.onabort = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}

export async function storedSigner(key: string): Promise<CryptoKey> {
    const signer = await keyStore("readonly", (store) => store.get(key));
    if (!signer) throw Error(chrome.i18n.getMessage("accountSeedMissing"));
    return signer;
}

export function storedSeed(key: string): Promise<string | undefined> {
    return keyStore("readonly", (store) => store.get("seed/" + key));
}

export function browserBackupKey(): Promise<CryptoKey | undefined> {
    return keyStore("readonly", (store) => store.get("browserBackupKey"));
}

export async function rememberBrowserBackupKey(key?: CryptoKey): Promise<void> {
    await keyStore("readwrite", (store) =>
        key ? store.put(key, "browserBackupKey") : store.delete("browserBackupKey"),
    );
}

export async function saveSigner(key: string, signer: CryptoKey, seed: string) {
    await keyStore("readwrite", (store) => {
        store.put(seed, "seed/" + key);
        return store.put(signer, key);
    });
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (value && typeof value === "object") {
        const fields = Object.keys(value)
            .sort()
            .map((k) => JSON.stringify(k) + ":" + canonical(value[k]));
        return "{" + fields.join(",") + "}";
    }
    return JSON.stringify(value);
}

export async function buildSignedAuthHeader(
    url: URL,
    method: string,
    body: unknown,
    key: string,
    privateKey: CryptoKey,
): Promise<string> {
    const proof = { key, time: Date.now(), nonce: crypto.randomUUID() };
    const data = {
        ...proof,
        method: method.toUpperCase(),
        origin: url.origin,
        path: url.pathname + url.search,
        body: body ?? {},
    };
    const sig = hex(
        await crypto.subtle.sign("Ed25519", privateKey, encoder.encode("bsb-federation/1/request\0" + canonical(data))),
    );
    return btoa(JSON.stringify({ ...proof, sig }))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
}

export async function signedPost(url: URL, body: object, key: string, privateKey: CryptoKey, headers = {}) {
    const json = JSON.stringify(body);
    const auth = await buildSignedAuthHeader(url, "POST", JSON.parse(json), key, privateKey);
    return fetch(url.href, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
        headers: { ...headers, "Content-Type": "application/json", "X-BSB-Auth": auth },
        body: json,
    });
}
