import Mocha from "mocha";
import fs from "fs";
import path from "path";
import { config } from "../src/config";
import { createMockServer } from "./mocks";
import { Logger } from "../src/utils/logger";
import { initDb } from "../src/databases/databases";
import { ImportMock } from "ts-mock-imports";
import * as rateLimitMiddlewareModule from "../src/middleware/requestRateLimit";
import rateLimit from "express-rate-limit";
import redis from "../src/service/redis/redis";
import { resetRedis, resetPostgres } from "./utils/reset";
import { installVideoDetailsMock } from "./mocks/videoDetailsMock";

async function init() {
    const caseDirectory = path.join(__dirname, "cases");
    const filter = process.env.TEST_FILE;
    const files = fs.readdirSync(caseDirectory).filter((file) => file.endsWith(".ts") && (!filter || file === filter));
    if (!files.length) throw new Error(`No test cases found for ${filter || caseDirectory}`);

    ImportMock.mockFunction(
        rateLimitMiddlewareModule,
        "rateLimitMiddleware",
        rateLimit({
            skip: () => true,
        }),
    );

    // delete old test database
    if (fs.existsSync(config.db)) fs.unlinkSync(config.db);
    if (fs.existsSync(config.privateDB)) fs.unlinkSync(config.privateDB);
    if (config?.redis?.enabled) await resetRedis();
    if (config?.postgres) await resetPostgres();

    await initDb();

    const dbMode = config.postgres ? "postgres" : "sqlite";
    Logger.info(`Database Mode: ${dbMode}`);

    // set commit at headCommit
    (global as any).HEADCOMMIT = "test";

    // Instantiate a Mocha instance.
    const mocha = new Mocha();
    for (const file of files) mocha.addFile(path.join(caseDirectory, file));

    await mocha.loadFilesAsync();
    installVideoDetailsMock();
    const { createServer } = await import("../src/app");

    const mockServer = createMockServer(() => {
        Logger.info("Started mock HTTP Server");
        const server = createServer(() => {
            Logger.info("Started main HTTP server");
            // Run the tests.
            mocha.run((failures) => {
                mockServer.close();
                server.close();
                redis.quit();
                process.exitCode = failures ? 1 : 0; // exit with non-zero status if there were failures
                process.exit();
            });
        });
    });
}

init();
