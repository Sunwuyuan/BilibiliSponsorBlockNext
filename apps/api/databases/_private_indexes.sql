-- sponsorTimes

CREATE INDEX IF NOT EXISTS "privateDB_sponsorTimes_v4"
    ON "sponsorTimes" USING btree
    ("videoID" ASC NULLS LAST, "cid" ASC NULLS LAST, service COLLATE pg_catalog."default" ASC NULLS LAST, "timeSubmitted" ASC NULLS LAST);

-- votes

CREATE INDEX IF NOT EXISTS "votes_userID"
    ON votes USING btree
    ("UUID" COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- categoryVotes

CREATE INDEX IF NOT EXISTS "categoryVotes_UUID"
    ON "categoryVotes" USING btree
    ("UUID" COLLATE pg_catalog."default" ASC NULLS LAST, "userID" COLLATE pg_catalog."default" ASC NULLS LAST, "hashedIP" COLLATE pg_catalog."default" ASC NULLS LAST, category COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- portVideoVotes

CREATE INDEX IF NOT EXISTS "portVideoVotes_UUID"
    ON "portVideoVotes" USING btree ("UUID", "userID");

-- Signed account activity, ordered within the authenticated account.
CREATE INDEX IF NOT EXISTS votes_account ON votes ("normalUserID", id DESC) WHERE type <> 20;
CREATE INDEX IF NOT EXISTS category_votes_user_time ON "categoryVotes" ("userID", "timeSubmitted" DESC);
CREATE INDEX IF NOT EXISTS port_votes_user_time ON "portVideoVotes" ("userID", "timeSubmitted" DESC) WHERE type <> 20;
