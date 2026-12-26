/** @jest-environment jsdom */
describe("port video submission", () => {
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

    test("handleContentMessage awaits submitPortVideo command and returns async ok/error payload", async () => {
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

        let resolveSubmit: () => void;
        let rejectSubmit: (reason?: unknown) => void;
        const submitHandler = jest
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        resolveSubmit = resolve;
                    }),
            )
            .mockImplementationOnce(
                () =>
                    new Promise<void>((_resolve, reject) => {
                        rejectSubmit = reject;
                    }),
            );
        app.commands.register("port/submitVideo", submitHandler);

        const okResponse = jest.fn();
        const handledFirst = handleContentMessage(
            { message: "submitPortVideo", ytbID: "dQw4w9WgXcQ" as never },
            null,
            okResponse,
        );
        expect(handledFirst).toBe(true);
        expect(okResponse).not.toHaveBeenCalled();

        resolveSubmit();
        await Promise.resolve();
        await Promise.resolve();
        expect(okResponse).toHaveBeenCalledWith({ ok: true });

        const errResponse = jest.fn();
        const handledSecond = handleContentMessage(
            { message: "submitPortVideo", ytbID: "dQw4w9WgXcQ" as never },
            null,
            errResponse,
        );
        expect(handledSecond).toBe(true);

        rejectSubmit("视频时长不一致");
        await Promise.resolve();
        await Promise.resolve();
        expect(errResponse).toHaveBeenCalledWith({ ok: false, error: "视频时长不一致" });
    });

    test("PortVideoSection clears loading and displays errors from submitPortVideo", async () => {
        jest.dontMock("../src/utils/parseVideoID");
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
            .mockResolvedValueOnce({ ok: false, error: "视频时长不一致" })
            .mockRejectedValueOnce(new Error("network error"))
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
            ref.current.setPortVideo(null);
        });

        const input = container.querySelector<HTMLInputElement>(".portVideoInput");
        const button = container.querySelector<HTMLButtonElement>(".portVideoButton");
        input.value = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

        await testAct(async () => {
            button.click();
        });
        expect(sendTabMessageAsync).toHaveBeenLastCalledWith({
            message: "submitPortVideo",
            ytbID: "dQw4w9WgXcQ",
        });
        expect(messageApi.error).toHaveBeenCalledWith("视频时长不一致");
        expect(ref.current.state.loading).toBe(false);

        await testAct(async () => {
            button.click();
        });
        expect(messageApi.error).toHaveBeenCalledWith("network error");
        expect(ref.current.state.loading).toBe(false);

        await testAct(async () => {
            button.click();
        });
        expect(ref.current.state.loading).toBe(false);
        expect(messageApi.error).toHaveBeenCalledTimes(2);

        await testAct(async () => {
            root.unmount();
        });
    });
});
