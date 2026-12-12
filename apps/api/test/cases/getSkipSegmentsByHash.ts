import { db } from "../../src/databases/databases";
import { partialDeepEquals, arrayPartialDeepEquals } from "../utils/partialDeepEquals";
import { getHash } from "../../src/utils/HashCacheUtil";
import assert from "assert";
import { client } from "../utils/httpClient";
import { resetRedis } from "../utils/reset";

describe("getSkipSegmentsByHash", () => {
    const endpoint = "/api/skipSegments";
    const getSegmentsByHash0Hash = "fdaff4dee1043451faa7398324fb63d8618ebcd11bddfe0491c488db12c6c910";
    const differentCategoryVidHash = "7fac44d1ee3257ec7f18953e2b5f991828de6854ad57193d1027c530981a89c0";
    const nonMusicOverlapVidHash = "306151f778f9bfd19872b3ccfc83cbab37c4f370717436bfd85e0a624cd8ba3c";
    const fullCategoryVidHash = "278fa987eebfe07ae3a4a60cf0663989ad874dd0c1f0430831d63c2001567e6f";
    const sharedCacheHashA = "c0deaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const sharedCacheHashB = "c0debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    before(async () => {
        const query =
            'INSERT INTO "sponsorTimes" ("videoID", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", views, category, "actionType", "service", "hidden", "shadowHidden", "hashedVideoID", "description") VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
        await db.prepare("run", query, [
            "getSegmentsByHash-0",
            1,
            10,
            2,
            0,
            "getSegmentsByHash-01",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            getSegmentsByHash0Hash,
            "",
        ]);
        await db.prepare("run", query, [
            "getSegmentsByHash-0",
            1,
            10,
            2,
            0,
            "getSegmentsByHash-02",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "PeerTube",
            0,
            0,
            getSegmentsByHash0Hash,
            "",
        ]);
        await db.prepare("run", query, [
            "getSegmentsByHash-0",
            20,
            30,
            2,
            0,
            "getSegmentsByHash-03",
            "testman",
            100,
            150,
            "intro",
            "skip",
            "YouTube",
            0,
            0,
            getSegmentsByHash0Hash,
            "",
        ]);
        await db.prepare("run", query, [
            "getSegmentsByHash-0",
            40,
            50,
            2,
            0,
            "getSegmentsByHash-04",
            "testman",
            0,
            50,
            "sponsor",
            "mute",
            "YouTube",
            0,
            0,
            getSegmentsByHash0Hash,
            "",
        ]);
        await db.prepare("run", query, [
            "getSegmentsByHash-noMatchHash",
            40,
            50,
            2,
            0,
            "getSegmentsByHash-noMatchHash",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            "fdaffnoMatchHash",
            "",
        ]);
        await db.prepare("run", query, [
            "getSegmentsByHash-1",
            60,
            70,
            2,
            0,
            "getSegmentsByHash-1",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            "3272fa85ee0927f6073ef6f07ad5f3146047c1abba794cfa364d65ab9921692b",
            "",
        ]);
        await db.prepare("run", query, [
            "onlyHidden",
            60,
            70,
            2,
            0,
            "onlyHidden",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            1,
            0,
            "f3a199e1af001d716cdc6599360e2b062c2d2b3fa2885f6d9d2fd741166cbbd3",
            "",
        ]);
        await db.prepare("run", query, [
            "highlightVid",
            60,
            60,
            2,
            0,
            "highlightVid-1",
            "testman",
            0,
            50,
            "poi_highlight",
            "poi",
            "YouTube",
            0,
            0,
            getHash("highlightVid", 1),
            "",
        ]);
        await db.prepare("run", query, [
            "highlightVid",
            70,
            70,
            2,
            0,
            "highlightVid-2",
            "testman",
            0,
            50,
            "poi_highlight",
            "poi",
            "YouTube",
            0,
            0,
            getHash("highlightVid", 1),
            "",
        ]);
        await db.prepare("run", query, [
            "longMuteVid-hash",
            40,
            45,
            2,
            0,
            "longMuteVid-hash-1",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-hash", 1),
            "",
        ]); //6613
        await db.prepare("run", query, [
            "longMuteVid-hash",
            30,
            35,
            2,
            0,
            "longMuteVid-hash-2",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-hash", 1),
            "",
        ]); //6613
        await db.prepare("run", query, [
            "longMuteVid-hash",
            2,
            80,
            2,
            0,
            "longMuteVid-hash-3",
            "testman",
            0,
            50,
            "sponsor",
            "mute",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-hash", 1),
            "",
        ]); //6613
        await db.prepare("run", query, [
            "longMuteVid-hash",
            3,
            78,
            2,
            0,
            "longMuteVid-hash-4",
            "testman",
            0,
            50,
            "sponsor",
            "mute",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-hash", 1),
            "",
        ]); //6613
        await db.prepare("run", query, [
            "longMuteVid-2-hash",
            1,
            15,
            2,
            0,
            "longMuteVid-2-hash-1",
            "testman",
            0,
            50,
            "sponsor",
            "mute",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-2-hash", 1),
            "",
        ]); //ab0c
        await db.prepare("run", query, [
            "longMuteVid-2-hash",
            30,
            35,
            2,
            0,
            "longMuteVid-2-hash-2",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-2-hash", 1),
            "",
        ]); //ab0c
        await db.prepare("run", query, [
            "longMuteVid-2-hash",
            2,
            80,
            2,
            0,
            "longMuteVid-2-hash-3",
            "testman",
            0,
            50,
            "sponsor",
            "mute",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-2-hash", 1),
            "",
        ]); //ab0c
        await db.prepare("run", query, [
            "longMuteVid-2-hash",
            3,
            78,
            2,
            0,
            "longMuteVid-2-hash-4",
            "testman",
            0,
            50,
            "sponsor",
            "mute",
            "YouTube",
            0,
            0,
            getHash("longMuteVid-2-hash", 1),
            "",
        ]); //ab0c
        await db.prepare("run", query, [
            "differentCategoryVid",
            60,
            70,
            2,
            0,
            "differentCategoryVid-1",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            differentCategoryVidHash,
            "",
        ]);
        await db.prepare("run", query, [
            "differentCategoryVid",
            60,
            70,
            2,
            1,
            "differentCategoryVid-2",
            "testman",
            0,
            50,
            "intro",
            "skip",
            "YouTube",
            0,
            0,
            differentCategoryVidHash,
            "",
        ]);
        await db.prepare("run", query, [
            "nonMusicOverlapVid",
            60,
            70,
            2,
            0,
            "nonMusicOverlapVid-1",
            "testman",
            0,
            50,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            nonMusicOverlapVidHash,
            "",
        ]);
        await db.prepare("run", query, [
            "nonMusicOverlapVid",
            60,
            70,
            2,
            1,
            "nonMusicOverlapVid-2",
            "testman",
            0,
            50,
            "music_offtopic",
            "skip",
            "YouTube",
            0,
            0,
            nonMusicOverlapVidHash,
            "",
        ]);
        await db.prepare("run", query, [
            "fullCategoryVid",
            60,
            70,
            2,
            0,
            "fullCategoryVid-1",
            "testman",
            0,
            50,
            "sponsor",
            "full",
            "YouTube",
            0,
            0,
            fullCategoryVidHash,
            "",
        ]);
        await db.prepare("run", query, [
            "fullCategoryVid",
            60,
            70,
            2,
            1,
            "fullCategoryVid-2",
            "testman",
            0,
            50,
            "selfpromo",
            "full",
            "YouTube",
            0,
            0,
            fullCategoryVidHash,
            "",
        ]);
        await db.prepare("run", query, [
            "shared-cache-video-a",
            1,
            10,
            1,
            0,
            "shared-cache-segment-a",
            "testman",
            0,
            0,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            sharedCacheHashA,
            "",
        ]);
        await db.prepare("run", query, [
            "shared-cache-video-b",
            20,
            30,
            1,
            0,
            "shared-cache-segment-b",
            "testman",
            0,
            0,
            "sponsor",
            "skip",
            "YouTube",
            0,
            0,
            sharedCacheHashB,
            "",
        ]);
    });

    beforeEach(() => resetRedis());

    it("loads the four-character candidate set before filtering a longer hash prefix", async () => {
        const longPrefixResponse = await client.get(`${endpoint}/${sharedCacheHashA.substring(0, 32)}`);
        const fourCharacterResponse = await client.get(`${endpoint}/c0de`);

        assert.deepStrictEqual(
            longPrefixResponse.data.map((entry: { videoID: string }) => entry.videoID),
            ["shared-cache-video-a"],
        );
        assert.deepStrictEqual(
            fourCharacterResponse.data
                .filter((entry: { videoID: string }) => entry.videoID.startsWith("shared-cache-video-"))
                .map((entry: { videoID: string }) => entry.videoID)
                .sort(),
            ["shared-cache-video-a", "shared-cache-video-b"],
        );
    });

    it("filters a longer hash prefix after a four-character candidate cache hit", async () => {
        await client.get(`${endpoint}/c0de`);
        const response = await client.get(`${endpoint}/${sharedCacheHashB.substring(0, 32)}`);

        assert.deepStrictEqual(
            response.data.map((entry: { videoID: string }) => entry.videoID),
            ["shared-cache-video-b"],
        );
    });

    it("Should be able to get a 200", (done) => {
        client
            .get(`${endpoint}/3272f`, { params: { categories: `["sponsor", "intro"]` } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return an empty array if no segments match a valid category", (done) => {
        client
            .get(`${endpoint}/3272f`, { params: { categories: `["outro"]` } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.equal(res.data.length, 0);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get an empty array if no videos", (done) => {
        client
            .get(`${endpoint}/11111`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const body = res.data;
                assert.strictEqual(body.length, 0);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get an empty array if only hidden videos", (done) => {
        client
            .get(`${endpoint}/f3a1`, { params: { categories: `["sponsor"]` } })
            .then((res) => {
                if (res.status !== 200) done(`non 200 status code, was ${res.status}`);
                else {
                    const body = res.data;
                    if (body.length === 0)
                        done(); // pass
                    else done("non empty array returned");
                }
            })
            .catch((err) => done(err));
    });

    it("Should return 400 prefix too short", (done) => {
        client
            .get(`${endpoint}/11`, { params: { categories: `["shilling"]` } })
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 prefix too long", (done) => {
        const prefix = "1".repeat(50);
        assert.ok(prefix.length > 33, "failed to generate long enough string");
        client
            .get(`${endpoint}/${prefix}`, { params: { categories: `["shilling"]` } })
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    for (const length of [4, 32]) {
        it(`Should accept a hexadecimal prefix at the ${length}-character boundary`, async () => {
            const response = await client.get(`${endpoint}/${"a".repeat(length)}`);

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, []);
        });
    }

    it("Should reject a three-character prefix", async () => {
        const response = await client.get(`${endpoint}/aaa`);

        assert.strictEqual(response.status, 400);
    });

    it("Should reject a correctly sized non-hexadecimal prefix", async () => {
        const response = await client.get(`${endpoint}/gggg`);

        assert.strictEqual(response.status, 400);
    });

    it("Should normalize an uppercase hexadecimal prefix", async () => {
        const response = await client.get(`${endpoint}/FDAF`);

        assert.strictEqual(response.status, 200);
        assert.ok(response.data.some((entry: { videoID: string }) => entry.videoID === "getSegmentsByHash-0"));
    });

    it("Should return an empty array for an unmatched prefix in range", (done) => {
        const prefix = "1".repeat(5);
        client
            .get(`${endpoint}/${prefix}`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.deepStrictEqual(res.data, []);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 for no hash", (done) => {
        client
            .get(`${endpoint}`, { params: { categories: `["shilling"]` } })
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 for bad format categories", (done) => {
        client
            .get(`${endpoint}/fdaf`, { params: { categories: "shilling" } })
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get multiple videos", (done) => {
        client
            .get(`${endpoint}/fdaf`, { params: { categories: `["sponsor","intro"]`, actionType: "skip" } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 2);
                assert.strictEqual(data[0].segments.length, 2);
                assert.strictEqual(data[1].segments.length, 1);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return all default categories and action types when filters are omitted", (done) => {
        client
            .get(`${endpoint}/fdaf`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                const expected = [
                    {
                        segments: [
                            {
                                category: "sponsor",
                                UUID: "getSegmentsByHash-01",
                            },
                            {
                                category: "intro",
                                UUID: "getSegmentsByHash-03",
                            },
                            {
                                category: "sponsor",
                                UUID: "getSegmentsByHash-04",
                            },
                        ],
                    },
                    {
                        segments: [
                            {
                                category: "sponsor",
                            },
                        ],
                    },
                ];
                assert.strictEqual(data.length, 2);
                assert.ok(partialDeepEquals(data, expected));
                assert.strictEqual(data[0].segments.length, 3);
                assert.strictEqual(data[1].segments.length, 1);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should apply an action type while retaining all default categories", (done) => {
        client
            .get(`${endpoint}/fdaf`, { params: { actionType: "skip" } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 2);
                assert.strictEqual(data[0].segments.length, 2);
                assert.strictEqual(data[1].segments.length, 1);
                const expected = [
                    {
                        segments: [
                            {
                                category: "sponsor",
                                UUID: "getSegmentsByHash-01",
                            },
                            {
                                category: "intro",
                                UUID: "getSegmentsByHash-03",
                            },
                        ],
                    },
                    {
                        segments: [
                            {
                                category: "sponsor",
                            },
                        ],
                    },
                ];
                assert.ok(partialDeepEquals(data, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should apply repeated action types while retaining all default categories", (done) => {
        client
            .get(`${endpoint}/fdaf?actionType=skip&actionType=mute`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 2);
                assert.strictEqual(data[0].segments.length, 3);
                assert.strictEqual(data[1].segments.length, 1);
                const expected = [
                    {
                        segments: [
                            {
                                category: "sponsor",
                                UUID: "getSegmentsByHash-01",
                            },
                            {
                                category: "intro",
                                UUID: "getSegmentsByHash-03",
                            },
                            {
                                UUID: "getSegmentsByHash-04",
                            },
                        ],
                    },
                    {
                        segments: [
                            {
                                category: "sponsor",
                            },
                        ],
                    },
                ];
                assert.ok(partialDeepEquals(data, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should apply JSON action types while retaining all default categories", (done) => {
        client
            .get(`${endpoint}/fdaf?actionTypes=["skip","mute"]`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 2);
                const expected = [
                    {
                        segments: [
                            {
                                category: "sponsor",
                                UUID: "getSegmentsByHash-01",
                            },
                            {
                                category: "intro",
                                UUID: "getSegmentsByHash-03",
                            },
                            {
                                UUID: "getSegmentsByHash-04",
                            },
                        ],
                    },
                    {
                        segments: [
                            {
                                category: "sponsor",
                            },
                        ],
                    },
                ];
                assert.ok(partialDeepEquals(data, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should ignore an unsupported service value and use YouTube", (done) => {
        client
            .get(`${endpoint}/fdaf`, { params: { service: "PeerTube", actionType: "skip" } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 2);
                const expected = [
                    {
                        segments: [
                            {
                                UUID: "getSegmentsByHash-01",
                            },
                            {
                                UUID: "getSegmentsByHash-03",
                            },
                        ],
                    },
                    {
                        segments: [
                            {
                                category: "sponsor",
                            },
                        ],
                    },
                ];
                assert.ok(partialDeepEquals(data, expected));
                assert.strictEqual(data[0].segments.length, 2);
                assert.strictEqual(data[1].segments.length, 1);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should only return one segment when fetching highlight segments", (done) => {
        client
            .get(`${endpoint}/c962`, { params: { category: "poi_highlight", actionType: "poi" } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 1);
                assert.strictEqual(data[0].segments.length, 1);
                assert.strictEqual(data[0].segments[0].category, "poi_highlight");
                assert.strictEqual(data[0].segments[0].actionType, "poi");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should not return POI when only skip actionType is requested", (done) => {
        client
            .get(`${endpoint}/c962`, { params: { category: "poi_highlight", actionType: "skip" } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.deepStrictEqual(res.data, []);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get multiple categories with repeating parameters", (done) => {
        client
            .get(`${endpoint}/fdaff4?&category=sponsor&category=intro`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 1);
                const expected = [
                    {
                        segments: [
                            {
                                segment: [1, 10],
                                category: "sponsor",
                                UUID: "getSegmentsByHash-01",
                            },
                            {
                                segment: [20, 30],
                                category: "intro",
                                UUID: "getSegmentsByHash-03",
                            },
                        ],
                    },
                ];
                assert.ok(partialDeepEquals(data, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get mute segment with small skip segment in middle", (done) => {
        client
            .get(`${endpoint}/6613?actionType=skip&actionType=mute`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 1);
                const expected = [
                    {
                        segments: [
                            {
                                UUID: "longMuteVid-hash-3",
                                actionType: "mute",
                            },
                            {
                                UUID: "longMuteVid-hash-2",
                                actionType: "skip",
                            },
                            {
                                UUID: "longMuteVid-hash-1",
                                actionType: "skip",
                            },
                        ],
                    },
                ];
                const expected2 = [
                    {
                        segments: [
                            {
                                UUID: "longMuteVid-hash-4",
                                actionType: "mute",
                            },
                            {
                                UUID: "longMuteVid-hash-2",
                                actionType: "skip",
                            },
                            {
                                UUID: "longMuteVid-hash-1",
                                actionType: "skip",
                            },
                        ],
                    },
                ];

                assert.ok(arrayPartialDeepEquals(data, expected) || arrayPartialDeepEquals(data, expected2));
                assert.strictEqual(data[0].segments.length, 3);
                done();
            })
            .catch((err) => done(err));
    });

    // This behavior was causing unintended consequence, uncommend when a solution is found
    // it("Should be able to get only one segment when two categories are at the same time", (done) => {
    //     client.get(`${endpoint}/7fac?categories=["sponsor","intro"]`)
    //         .then(res => {
    //             assert.strictEqual(res.status, 200);
    //             const data = res.data;
    //             assert.strictEqual(data.length, 1);
    //             const expected = [{
    //                 segments: [{
    //                     category: "intro"
    //                 }]
    //             }];
    //             assert.ok(partialDeepEquals(data, expected));
    //             assert.strictEqual(data[0].segments.length, 1);
    //             done();
    //         })
    //         .catch(err => done(err));
    // });

    it("Should be able to get overlapping segments where one is non music and one is other", (done) => {
        client
            .get(`${endpoint}/3061?categories=["sponsor","music_offtopic"]`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 1);
                const expected = [
                    {
                        segments: [
                            {
                                category: "sponsor",
                            },
                            {
                                category: "music_offtopic",
                            },
                        ],
                    },
                ];
                assert.ok(partialDeepEquals(data, expected));
                assert.strictEqual(data[0].segments.length, 2);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get mute segment with small skip segment in middle (2)", (done) => {
        client
            .get(`${endpoint}/ab0c?actionType=skip&actionType=mute`)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 1);
                const expected = [
                    {
                        segments: [
                            {
                                UUID: "longMuteVid-2-hash-1",
                                actionType: "mute",
                            },
                            {
                                UUID: "longMuteVid-2-hash-2",
                                actionType: "skip",
                            },
                        ],
                    },
                ];
                const expected2 = [
                    {
                        segments: [
                            {
                                UUID: "longMuteVid-2-hash-3",
                                actionType: "mute",
                            },
                            {
                                UUID: "longMuteVid-2-hash-2",
                                actionType: "skip",
                            },
                        ],
                    },
                ];
                const expected3 = [
                    {
                        segments: [
                            {
                                UUID: "longMuteVid-2-hash-4",
                                actionType: "mute",
                            },
                            {
                                UUID: "longMuteVid-2-hash-2",
                                actionType: "skip",
                            },
                        ],
                    },
                ];

                assert.ok(
                    partialDeepEquals(data, expected, false) || partialDeepEquals(data, expected2) || partialDeepEquals(data, expected3),
                );
                assert.strictEqual(data[0].segments.length, 2);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should only return one segment when fetching full video segments", (done) => {
        client
            .get(`${endpoint}/278f`, { params: { category: ["sponsor", "selfpromo"], actionType: "full" } })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = (res.data as Array<any>).sort((a, b) => a.videoID.localeCompare(b.videoID));
                assert.strictEqual(data.length, 1);
                assert.strictEqual(data[0].segments.length, 1);
                assert.strictEqual(data[0].segments[0].category, "selfpromo");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 if categories are is number", (done) => {
        client
            .get(`${endpoint}/17bf?categories=3`)
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 if actionTypes is number", (done) => {
        client
            .get(`${endpoint}/17bf?actionTypes=3`)
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 if actionTypes are invalid json", (done) => {
        client
            .get(`${endpoint}/17bf?actionTypes={test}`)
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });
});
