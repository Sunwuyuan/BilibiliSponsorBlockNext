import { readFileSync } from "fs";
import { Postgres } from "../databases/Postgres";
import { join } from "path";
import { Router } from "express";
import { config } from "../config";
import { db } from "../databases/databases";
import { getHashCache } from "../utils/HashCacheUtil";
import { getCategoryNames, getCategoryDefinition } from "../config/categories";
import { isUserBanned } from "./checkBan";

// The journal contains public records only. Repeated scans reconcile edits and withdrawals.
let captured = false;
interface Journal {
    setting(key: string): string | undefined;
    set(key: string, value: string): void;
    observe(kind: string, user: string, data: object): void;
    transaction(work: () => void): void;
    db: { prepare(sql: string): { run(value: string): { changes: number } } };
}
async function scan(journal: Journal) {
    const primary = db instanceof Postgres && !config.readOnly && config.mode !== "mirror";
    if (primary) {
        if (!captured) {
            await (db as Postgres).transaction(async (client) => {
                await client.query("SET LOCAL lock_timeout='2s'");
                await client.query(readFileSync(join(process.cwd(), "federation/capture.sql"), "utf8"));
            });
            captured = true;
        }
        const changes = await db.prepare(
            "all",
            "SELECT id,actor,kind,payload FROM public.bsb_federation_changes ORDER BY id LIMIT 256",
            [],
            { useReplica: false },
        );
        if (changes.length) {
            journal.transaction(() => {
                for (const r of changes) {
                    if (!/^(?:[a-f0-9]{64}|PORT)$/.test(r.actor)) continue;
                    if (!journal.db.prepare("INSERT OR IGNORE INTO applied_changes VALUES(?)").run(String(r.id)).changes) continue;
                    journal.observe(r.kind, r.actor, r.payload);
                }
            });
            const ids = changes.map((r: { id: string }) => String(r.id));
            await (db as Postgres).transaction(async (client) => {
                await client.query("DELETE FROM public.bsb_federation_changes WHERE id=ANY($1::bigint[])", [ids]);
            });
            journal.transaction(() => {
                for (const id of ids) journal.db.prepare("DELETE FROM applied_changes WHERE id=?").run(id);
            });
        }
    }
    const cursor = journal.setting("segmentsCursor") || "";
    const rows = await db.prepare(
        "all",
        `SELECT "UUID" AS uuid,"userID" AS actor,"videoID" AS video,cid,"startTime" AS start,"endTime" AS finish,category,"actionType" AS action,votes,hidden,"shadowHidden" AS shadow FROM public."sponsorTimes" WHERE "UUID">? ORDER BY "UUID" LIMIT 256`,
        [cursor],
    );
    journal.transaction(() => {
        for (const r of rows) {
            if (!/^(?:[a-f0-9]{64}|PORT)$/.test(r.actor) || !/^[\w-]{1,128}$/.test(r.uuid)) continue;
            if (Number(r.hidden) || Number(r.shadow) || Number(r.votes) <= -2) journal.observe("withdraw", r.actor, { uuid: r.uuid });
            else if ([r.start, r.finish, r.votes].every((n) => Number.isFinite(Number(n))))
                journal.observe("segment", r.actor, {
                    uuid: r.uuid,
                    video: String(r.video),
                    cid: String(r.cid ?? ""),
                    start: Number(r.start),
                    end: Number(r.finish),
                    category: String(r.category),
                    action: String(r.action),
                    votes: Number(r.votes),
                });
        }
        journal.set("segmentsCursor", rows.length === 256 ? rows[rows.length - 1].uuid : "");
    });
    const portCursor = journal.setting("portsCursor") || "";
    const ports = await db.prepare(
        "all",
        `SELECT "UUID" AS uuid,"userID" AS actor,"bvID" AS video,"ytbID" AS youtube,cid,votes,hidden FROM public."portVideo" WHERE "UUID">? ORDER BY "UUID" LIMIT 256`,
        [portCursor],
    );
    journal.transaction(() => {
        for (const p of ports) {
            if (!/^[a-f0-9]{64}$/.test(p.actor) || !/^[\w-]{1,128}$/.test(p.uuid)) continue;
            if (Number(p.hidden) || Number(p.votes) <= -2) journal.observe("unport", p.actor, { uuid: p.uuid });
            else if (/^BV[0-9A-Za-z]{10}$/.test(p.video) && /^[A-Za-z0-9_-]{11}$/.test(p.youtube) && /^\d{0,32}$/.test(p.cid ?? "")) {
                journal.observe("port", p.actor, {
                    uuid: p.uuid,
                    video: p.video,
                    youtube: p.youtube,
                    cid: String(p.cid ?? ""),
                    votes: Number(p.votes),
                });
            }
        }
        journal.set("portsCursor", ports.length === 256 ? ports[ports.length - 1].uuid : "");
    });
    const nameCursor = journal.setting("namesCursor") || "";
    const names = await db.prepare(
        "all",
        `SELECT "userID" AS actor,"userName" AS name FROM public."userNames" WHERE "userID">? ORDER BY "userID" LIMIT 96`,
        [nameCursor],
    );
    journal.transaction(() => {
        for (const n of names)
            if (/^[a-f0-9]{64}$/.test(n.actor) && typeof n.name === "string" && n.name.length <= 128)
                journal.observe("name", n.actor, { name: n.name });
        journal.set("namesCursor", names.length === 96 ? names[names.length - 1].actor : "");
    });
}
export function installFederation(router: Router) {
    if (!process.env.BSB_FEDERATION_ORIGIN) return (): void => undefined;
    const { install } = module.require(join(process.cwd(), "federation/http.cjs"));
    const url = process.env.BSB_FEDERATION_ORIGIN;
    const localOnly = config.mode === "development" && /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(url);
    const categoryActions = Object.fromEntries(getCategoryNames().map((name) => [name, getCategoryDefinition(name).actions]));
    return install(router, {
        url,
        localOnly,
        categoryActions,
        dir: process.env.BSB_FEDERATION_DIR || "./federation-state",
        adminToken: process.env.BSB_FEDERATION_ADMIN_TOKEN,
        minLength: config.minUserIDLength,
        legacy: getHashCache,
        localBan: isUserBanned,
        scan,
    });
}
