import { Request, Response } from "express";
import { config } from "../config";
import { OtaCache } from "../service/ota";
import sponsorRegex from "../config/ota/sponsorRegex.json";

const cache = new OtaCache();
const bundled = JSON.stringify({
    schemaVersion: 1,
    configs: {
        sponsorRegex,
        servers: {
            schemaVersion: 1,
            data: { version: 1, nodes: [{ id: "bsb-next", address: "https://bsb.wuyuan.dev", kind: "primary" }] },
        },
    },
});

export function warmOtaConfig(): void {
    if (config.ota.enabled && !config.ota.bundled) void cache.get();
}

export async function getOta(_req: Request, res: Response): Promise<Response> {
    if (!config.ota.enabled) return res.status(503).set("Cache-Control", "no-store").send({ error: "ota_disabled" });
    const body = config.ota.bundled ? bundled : await cache.get();
    if (!body) return res.status(503).set("Cache-Control", "no-store").send({ error: "ota_unavailable" });
    return res.status(200).set("Cache-Control", "public, max-age=300").type("application/json").send(body);
}
