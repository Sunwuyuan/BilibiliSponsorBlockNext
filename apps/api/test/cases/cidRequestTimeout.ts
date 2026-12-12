import assert from "assert";
import express from "express";
import { AddressInfo } from "net";
import { setTimeout as sleep } from "timers/promises";
import sinon from "sinon";
import * as migration from "../../src/service/cid/cidReplacement";
import { postCidReplacement } from "../../src/routes/cidReplacement";
import { CidReplacement } from "../../src/types/cidReplacement.model";
import { client } from "../utils/httpClient";

describe("CID request connection timeout", () => {
    it("returns a slow verification result despite a shorter server socket timeout", async () => {
        const result = { status: "inconclusive", reason: "verification_unavailable" } as CidReplacement;
        const stub = sinon.stub(migration, "reportCidReplacement").callsFake(async () => {
            await sleep(200);
            return result;
        });
        const app = express();
        app.use(express.json());
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        app.post("/api/cidReplacement", postCidReplacement);
        const server = app.listen(0, "127.0.0.1");
        server.setTimeout(50);
        try {
            await new Promise<void>((resolve) => server.once("listening", resolve));
            const port = (server.address() as AddressInfo).port;
            const response = await client.post(
                `http://127.0.0.1:${port}/api/cidReplacement`,
                {
                    videoID: "BV1xx411c7mD",
                    oldCid: "1001001",
                    newCid: "1001002",
                },
                { timeout: 2000 },
            );
            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, result);
            assert.strictEqual(server.timeout, 50);
        } finally {
            stub.restore();
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        }
    });
});
