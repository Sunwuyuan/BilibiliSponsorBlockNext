import assert from "assert";
import sinon from "sinon";
import * as VoteRepository from "../../src/dao/voteRepository";
import * as Locks from "../../src/service/redis/redisLock";
import { voteSegment } from "../../src/service/vote/voteService";
import { Category, SegmentUUID } from "../../src/types/segments.model";
import { userID, ip, insert, useMultiPartFixture } from "../utils/multiPartSegments";

describe("categoryVoteLifecycle", () => {
    useMultiPartFixture();

    it("keeps category vote locked until completion and converts failures to 500", async () => {
        await insert("multipart-category-vote", "1", 100, 1);
        let rejectQuery: (error: Error) => void;
        let enteredQuery: () => void;
        const entered = new Promise<void>((resolve) => {
            enteredQuery = resolve;
        });
        const unlock = sinon.spy();
        const lock = sinon.stub(Locks, "acquireLock").resolves({ status: true, unlock });
        const query = sinon.stub(VoteRepository, "findUserCategoryVote").callsFake(
            () =>
                new Promise((_, reject) => {
                    rejectQuery = reject;
                    enteredQuery();
                }),
        );
        try {
            const pending = voteSegment(ip, "multipart-category-vote" as SegmentUUID, userID, undefined, "intro" as Category);
            await entered;
            sinon.assert.notCalled(unlock);
            rejectQuery(new Error("category lookup failed"));
            assert.strictEqual((await pending).status, 500);
            sinon.assert.calledOnce(unlock);
        } finally {
            query.restore();
            lock.restore();
        }
    });
});
