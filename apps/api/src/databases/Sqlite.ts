import { AtomicStatement, IDatabase, QueryType } from "./IDatabase";
import Sqlite3, { Database, Database as SQLiteDatabase } from "better-sqlite3";
import fs from "fs";
import path from "path";
import { getHash } from "../utils/HashCacheUtil";

import { Logger } from "../utils/logger";

export class Sqlite implements IDatabase {
    private db: SQLiteDatabase;

    constructor(private config: SqliteConfig) {}

    // eslint-disable-next-line require-await
    async prepare(type: QueryType, query: string, params: any[] = []): Promise<any | any[]> {
        if (this.config.readOnly && type === "run") {
            throw new Error("Database writes are disabled in read-only mode");
        }

        // Logger.debug(`prepare (sqlite): type: ${type}, query: ${query}, params: ${params}`);
        const preparedQuery = this.db.prepare(Sqlite.processQuery(query));

        switch (type) {
            case "get": {
                return preparedQuery.get(...params);
            }
            case "all": {
                return preparedQuery.all(...params);
            }
            case "run": {
                preparedQuery.run(...params);
                break;
            }
        }
    }

    // eslint-disable-next-line require-await
    async init(): Promise<void> {
        // Make dirs if required
        if (!fs.existsSync(path.join(this.config.dbPath, "../"))) {
            fs.mkdirSync(path.join(this.config.dbPath, "../"));
        }

        this.db = new Sqlite3(this.config.dbPath, { readonly: this.config.readOnly, fileMustExist: !this.config.createDbIfNotExists });

        if (this.config.createDbIfNotExists && !this.config.readOnly && fs.existsSync(this.config.dbSchemaFileName)) {
            this.db.exec(Sqlite.processUpgradeQuery(fs.readFileSync(this.config.dbSchemaFileName).toString()));
        }

        if (!this.config.readOnly) {
            // TODO: remove this type casting wrapper
            const wrapper = (...params: unknown[]): unknown => {
                if (typeof params[0] === "string") {
                    return getHash(params[0], 1);
                }
            };
            this.db.function("sha256", wrapper);

            // Upgrade database if required
            Sqlite.upgradeDB(this.db, this.config.fileNamePrefix, this.config.dbSchemaFolder);
        }

        // TODO: remove this type casting wrapper
        const wrapper = (...params: unknown[]): unknown => {
            if (params.length == 2 && typeof params[0] === "string" && typeof params[1] === "string") {
                return params[1].match(params[0]) ? 1 : 0;
            }
        };
        this.db.function("regexp", { deterministic: true }, wrapper);

        // Enable WAL mode checkpoint number
        if (this.config.enableWalCheckpointNumber) {
            this.db.exec("PRAGMA journal_mode=WAL;");
            this.db.exec("PRAGMA wal_autocheckpoint=1;");
        }

        // Enable Memory-Mapped IO
        this.db.exec("pragma mmap_size= 500000000;");
    }

    attachDatabase(database: string, attachAs: string): void {
        this.db.prepare(`ATTACH ? as ${attachAs}`).run(database);
    }

    /** Synchronous batch: no other request can interleave on the shared SQLite connection. */
    atomicBatch(statements: AtomicStatement[]): void {
        if (!this.supportsAtomicBatch()) throw new Error("cid_migration_requires_rollback_journal");
        this.runWriteBatch(statements);
    }

    runWriteBatch(statements: AtomicStatement[]): void {
        if (this.config.readOnly) throw new Error("Database writes are disabled in read-only mode");
        this.db
            .transaction(() => {
                for (const statement of statements) {
                    const query = Sqlite.processQuery(statement.query.replace(/\bprivate\.(?=")/g, "privateDB."));
                    const prepared = this.db.prepare(query);
                    if (statement.expected) {
                        const row = prepared.get(...statement.params) as Record<string, unknown> | undefined;
                        if (row?.[statement.expected.field] !== statement.expected.value) throw new Error("cid_migration_snapshot_changed");
                    } else prepared.run(...statement.params);
                }
            })
            .immediate();
    }

    supportsAtomicBatch(): boolean {
        if (!this.db || this.config.dbPath === ":memory:") return false;
        const databases = this.db.pragma("database_list") as { name: string; file: string }[];
        if (!databases.some((d) => d.name === "privateDB" && d.file)) return false;
        return ["main", "privateDB"].every((name) =>
            ["delete", "truncate", "persist"].includes(String(this.db.pragma(`${name}.journal_mode`, { simple: true }))),
        );
    }

    private static processQuery(query: string): string {
        // Each legacy adapter already selects its own public/private database.
        query = query.replace(/\b(?:public|private)\.(?=")/g, "");
        if (query.includes("DISTINCT ON")) {
            const column = query.match(/DISTINCT ON \((.*)\) (.*)/)[1];
            query = query.replace(/DISTINCT ON \((.*)\)/g, "");

            const parts = query.split("ORDER BY");

            query = `${parts[0]} GROUP BY ${column} ORDER BY ${parts[1]}`;
        }

        return query.replace(/ ~\* /g, " REGEXP ");
    }

    private static upgradeDB(db: Database, fileNamePrefix: string, schemaFolder: string) {
        const versionCodeInfo = db.prepare("SELECT value FROM config WHERE key = ?").get("version");
        let versionCode = versionCodeInfo ? (versionCodeInfo as { value: any }).value : 0;

        let path = `${schemaFolder}/_upgrade_${fileNamePrefix}_${parseInt(versionCode) + 1}.sql`;
        Logger.debug(`db update: trying ${path}`);
        while (fs.existsSync(path)) {
            Logger.debug(`db update: updating ${path}`);
            db.exec(this.processUpgradeQuery(fs.readFileSync(path).toString()));

            versionCode = (db.prepare("SELECT value FROM config WHERE key = ?").get("version") as { value: any }).value;
            path = `${schemaFolder}/_upgrade_${fileNamePrefix}_${parseInt(versionCode) + 1}.sql`;
            Logger.debug(`db update: trying ${path}`);
        }
        Logger.debug(`db update: no file ${path}`);
    }

    private static processUpgradeQuery(query: string): string {
        return query.replace(/^.*--!sqlite-ignore/gm, "");
    }

    highLoad() {
        return false;
    }

    shouldUseRedisTimeout() {
        return false;
    }
}

export interface SqliteConfig {
    dbPath: string;
    dbSchemaFileName: string;
    dbSchemaFolder: string;
    fileNamePrefix: string;
    readOnly: boolean;
    createDbIfNotExists: boolean;
    enableWalCheckpointNumber: boolean;
}
