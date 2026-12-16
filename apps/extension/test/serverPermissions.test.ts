import { getServerPermissionPattern, requestServerPermissions } from "../src/options/serverPermissions";

describe("requestServerPermissions", () => {
    const request = jest.fn();
    const contains = jest.fn();

    beforeEach(() => {
        request.mockReset();
        contains.mockReset();
        (globalThis as unknown as { chrome: unknown }).chrome = {
            permissions: { request, contains },
            runtime: {},
        };
    });

    it("calls permissions.request synchronously so Firefox keeps the user gesture", () => {
        request.mockImplementation((_perms, callback) => callback(true));

        const result = requestServerPermissions(["https://bsb.example.com/api", "https://bsb.example.com/"]);

        // Must already have been called before any await/microtask.
        expect(request).toHaveBeenCalledTimes(1);
        expect(request.mock.calls[0][0]).toEqual({ origins: ["https://bsb.example.com/*"], permissions: [] });
        expect(contains).not.toHaveBeenCalled();
        return expect(result).resolves.toBe(true);
    });

    it("resolves false when the browser reports an error", async () => {
        request.mockImplementation((_perms, callback) => {
            (
                globalThis as unknown as { chrome: { runtime: { lastError?: { message: string } } } }
            ).chrome.runtime.lastError = {
                message: "permissions.request may only be called from a user input handler",
            };
            callback(undefined);
        });
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

        await expect(requestServerPermissions(["https://bsb.example.com"])).resolves.toBe(false);
        warn.mockRestore();
    });

    it("resolves false when request throws (Firefox outside a user input handler)", async () => {
        request.mockImplementation(() => {
            throw new Error("permissions.request may only be called from a user input handler");
        });
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

        await expect(requestServerPermissions(["https://bsb.example.com"])).resolves.toBe(false);
        warn.mockRestore();
    });

    it("skips the request when there are no valid addresses", async () => {
        await expect(requestServerPermissions(["not a url"])).resolves.toBe(true);
        expect(request).not.toHaveBeenCalled();
    });

    it("builds host patterns without the port or path", () => {
        expect(getServerPermissionPattern("http://localhost:8080/api")).toBe("http://localhost/*");
        expect(getServerPermissionPattern("nope")).toBeNull();
    });
});
