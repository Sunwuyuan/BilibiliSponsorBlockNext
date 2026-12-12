import { config } from "../config";
import { Sqlite } from "./Sqlite";
import { Postgres } from "./Postgres";
import { IDatabase } from "./IDatabase";

let db: IDatabase;
let privateDB: IDatabase;
if (config.postgres?.enabled) {
    for (const connection of [config.postgres, config.postgresReadOnly]) {
        if (connection?.enabled && connection.privateDB && connection.privateDB !== connection.db) {
            throw new Error(
                "Separate postgres.privateDB is no longer supported. Migrate to the private schema and remove privateDB from PostgreSQL config.",
            );
        }
    }
    db = new Postgres({
        dbSchemaFileName: config.dbSchema,
        dbSchemaFolder: config.schemaFolder,
        fileNamePrefix: "sponsorTimes",
        schema: "public",
        readOnly: config.readOnly,
        createDbIfNotExists: config.createDatabaseIfNotExist,
        postgres: {
            ...config.postgres,
            database: config.postgres.db,
        },
        postgresReadOnly: config.postgresReadOnly
            ? {
                  ...config.postgresReadOnly,
                  database: config.postgresReadOnly.db,
              }
            : null,
    });

    privateDB = new Postgres({
        dbSchemaFileName: config.privateDBSchema,
        dbSchemaFolder: config.schemaFolder,
        fileNamePrefix: "private",
        schema: "private",
        readOnly: config.readOnly,
        createDbIfNotExists: config.createDatabaseIfNotExist,
        postgres: {
            ...config.postgres,
            max: config.postgresPrivateMax ?? config.postgres.max,
            database: config.postgres.db,
        },
        postgresReadOnly: config.postgresReadOnly
            ? {
                  ...config.postgresReadOnly,
                  database: config.postgresReadOnly.db,
              }
            : null,
    });
} else {
    db = new Sqlite({
        dbPath: config.db,
        dbSchemaFileName: config.dbSchema,
        dbSchemaFolder: config.schemaFolder,
        fileNamePrefix: "sponsorTimes",
        readOnly: config.readOnly,
        createDbIfNotExists: config.createDatabaseIfNotExist,
        enableWalCheckpointNumber: !config.readOnly && config.mode === "production",
    });
    privateDB = new Sqlite({
        dbPath: config.privateDB,
        dbSchemaFileName: config.privateDBSchema,
        dbSchemaFolder: config.schemaFolder,
        fileNamePrefix: "private",
        readOnly: config.readOnly,
        createDbIfNotExists: config.createDatabaseIfNotExist,
        enableWalCheckpointNumber: false,
    });
}
async function initDb(): Promise<void> {
    await db.init();
    if (db instanceof Postgres && privateDB instanceof Postgres) {
        await privateDB.init(db.initializedNewSchema);
    } else {
        await privateDB.init();
    }

    if (db instanceof Sqlite) {
        // Attach private db to main db
        (db as Sqlite).attachDatabase(config.privateDB, "privateDB");
    }
}

export { db, privateDB, initDb };
