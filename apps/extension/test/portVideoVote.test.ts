/** @jest-environment jsdom */
import type { NewVideoID } from "../src/types";

describe("port video voting", () => {
    beforeEach(() => {
        jest.resetModules();
        Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
        (global as unknown as { chrome: typeof chrome }).chrome = {
            runtime: {
                onMessage: { addListener: jest.fn() },
                sendMessage: jest.fn(),
                getManifest: jest.fn(() => ({ manifest_version: 3, version: "0.1.10" })),
                getURL: jest.fn((path: string) => path),
                id: "test-extension",
                lastError: null,
            },
            storage: {
                sync: {
                    get: jest.fn((_: unknown, cb: (value: Record<string, unknown>) => void) => cb({})),
                    set: jest.fn(),
                    remove: jest.fn(),
                },
                local: {
                    get: jest.fn((_: unknown, cb: (value: Record<string, unknown>) => void) => cb({})),
                    set: jest.fn((_: unknown, cb?: () => void) => cb?.()),
                    remove: jest.fn(),
                },
                onChanged: { addListener: jest.fn() },
            },
            i18n: {
                getMessage: jest.fn((key: string) => key),
            },
            extension: {
                inIncognitoContext: false,
            },
        } as unknown as typeof chrome;
    });

    test("postPortVideoVote strips +cid from bvID and throws server message on failure", async () => {
        const asyncRequestToServer = jest.fn();
        jest.doMock("../src/config", () => ({
            __esModule: true,
            default: { config: { userID: "user-123" } },
        }));
        jest.doMock("../src/requests/requests", () => ({
            asyncRequestToServer,
        }));

        const { postPortVideoVote } = await import("../src/requests/portVideo");

        asyncRequestToServer.mockResolvedValueOnce({ ok: true, status: 200, responseText: "OK" });
        await postPortVideoVote("port-uuid-1", "BV1xx411c7mD+123456" as NewVideoID, 1);

        expect(asyncRequestToServer).toHaveBeenCalledWith("POST", "/api/votePort", {
            UUID: "port-uuid-1",
            bvID: "BV1xx411c7mD",
            userID: "user-123",
            type: 1,
        });

        asyncRequestToServer.mockResolvedValueOnce({ ok: false, status: 400, responseText: "视频BV号有误" });
        await expect(postPortVideoVote("port-uuid-1", "BV1xx411c7mD+123456" as NewVideoID, 0)).rejects.toBe(
            "视频BV号有误",
        );
    });

    test("handleContentMessage awaits votePortVideo command and returns async ok/error payload", async () => {
        jest.doMock("../src/config", () => ({
            __esModule: true,
            default: { configSyncListeners: [] },
        }));
        jest.doMock("../src/utils/video", () => ({
            checkVideoIDChange: jest.fn(),
            getChannelIDInfo: jest.fn(() => ({ id: null, status: 0 })),
            getVideo: jest.fn(() => ({ currentTime: 0, duration: 100 })),
            getVideoID: jest.fn(() => "BV1xx411c7mD+123"),
        }));
        jest.doMock("../src/utils/parseVideoID", () => ({
            getBilibiliVideoID: jest.fn(async () => "BV1xx411c7mD+123"),
        }));
        jest.doMock("../src/thumbnail-utils/thumbnailManagement", () => ({
            checkPageForNewThumbnails: jest.fn(),
        }));
        jest.doMock("../src/utils", () => ({
            __esModule: true,
            default: jest.fn().mockImplementation(() => ({
                getSponsorTimeFromUUID: jest.fn(),
                addHiddenSegment: jest.fn(),
            })),
        }));

        const { createContentApp } = await import("../src/content/app");
        const { handleContentMessage } = await import("../src/content/messageHandler");
        const app = createContentApp();

        let resolveVote: () => void;
        let rejectVote: (reason?: unknown) => void;
        const voteHandler = jest
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        resolveVote = resolve;
                    }),
            )
            .mockImplementationOnce(
                () =>
                    new Promise<void>((_resolve, reject) => {
                        rejectVote = reject;
                    }),
            );
        app.commands.register("port/voteVideo", voteHandler);

        const okResponse = jest.fn();
        const handledFirst = handleContentMessage(
            { message: "votePortVideo", UUID: "port-1", vote: 1, bvid: "BV1xx411c7mD" as never },
            null,
            okResponse,
        );
        expect(handledFirst).toBe(true);
        expect(okResponse).not.toHaveBeenCalled();

        resolveVote();
        await Promise.resolve();
        await Promise.resolve();
        expect(okResponse).toHaveBeenCalledWith({ ok: true });

        const errResponse = jest.fn();
        const handledSecond = handleContentMessage(
            { message: "votePortVideo", UUID: "port-1", vote: 0, bvid: "BV1xx411c7mD" as never },
            null,
            errResponse,
        );
        expect(handledSecond).toBe(true);

        rejectVote(new Error("403 forbidden"));
        await Promise.resolve();
        await Promise.resolve();
        expect(errResponse).toHaveBeenCalledWith({ ok: false, error: "403 forbidden" });
    });

    test("PortVideoSection clears loading and displays error or success from votePortVideo", async () => {
        jest.doMock("../src/config", () => ({
            __esModule: true,
            default: { config: { showPortVideoButton: true } },
        }));

        const ReactMod = await import("react");
        const { act: testAct } = ReactMod;
        const { createRoot } = await import("react-dom/client");
        const { PortVideoSection } = await import("../src/popup/PortVideoSection");
        const messageApi = {
            success: jest.fn(),
            error: jest.fn(),
            info: jest.fn(),
            warning: jest.fn(),
            loading: jest.fn(),
        };
        const sendTabMessageAsync = jest
            .fn()
            .mockResolvedValueOnce({ ok: false, error: "投票失败" })
            .mockResolvedValueOnce({ ok: true });

        const ref = ReactMod.createRef<InstanceType<typeof PortVideoSection>>();
        const container = document.createElement("div");
        const root = createRoot(container);

        await testAct(async () => {
            root.render(
                ReactMod.createElement(PortVideoSection, {
                    ref,
                    messageApi: messageApi as never,
                    sendTabMessage: jest.fn(),
                    sendTabMessageAsync,
                }),
            );
        });
        await testAct(async () => {
            ref.current.setPortVideo({
                bvID: "BV1xx411c7mD" as never,
                cid: "123" as never,
                ytbID: "dQw4w9WgXcQ" as never,
                UUID: "port-1",
                votes: 0,
                locked: false,
            });
        });

        const downvoteIcon = container.querySelectorAll<HTMLElement>(".voteButton")[1];
        await testAct(async () => {
            downvoteIcon.click();
        });
        expect(messageApi.error).toHaveBeenCalledWith("投票失败");
        expect(ref.current.state.loading).toBe(false);

        const upvoteIcon = container.querySelectorAll<HTMLElement>(".voteButton")[0];
        await testAct(async () => {
            upvoteIcon.click();
        });
        expect(messageApi.success).toHaveBeenCalledWith("voted");
        expect(ref.current.state.loading).toBe(false);

        await testAct(async () => {
            root.unmount();
        });
    });
});
