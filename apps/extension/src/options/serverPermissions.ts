export function getServerPermissionPattern(address: string): string | null {
    try {
        const url = new URL(address);
        return `${url.protocol}//${url.hostname}/*`;
    } catch {
        return null;
    }
}

/**
 * Firefox only allows permissions.request() synchronously inside a user input
 * handler, so it must be called before any await (checking contains() first
 * loses the gesture). request() resolves without prompting when already granted.
 */
export function requestServerPermissions(addresses: string[]): Promise<boolean> {
    const origins = [
        ...new Set(addresses.map(getServerPermissionPattern).filter((origin): origin is string => origin !== null)),
    ];
    if (origins.length === 0) return Promise.resolve(true);
    if (!chrome.permissions?.request) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
        try {
            chrome.permissions.request({ origins, permissions: [] }, (granted) => {
                const error = chrome.runtime?.lastError;
                if (error) console.warn("[BSB] Server permission request failed:", error.message);
                resolve(Boolean(granted) && !error);
            });
        } catch (error) {
            console.warn("[BSB] Server permission request failed:", error);
            resolve(false);
        }
    });
}
