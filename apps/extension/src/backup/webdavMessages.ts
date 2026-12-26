import { BackupFormatError } from "./snapshot";
import { WebDavError } from "./webdav";

/** Localized, user-facing description of a backup failure (options page and background). */
export function describeWebDavError(error: unknown): string {
    const msg = (key: string, substitutions?: string | string[]) => chrome.i18n.getMessage(key, substitutions);
    if (error instanceof BackupFormatError) return msg("webdavErrorFormat");
    if (error instanceof WebDavError) {
        switch (error.kind) {
            case "invalidUrl":
                return msg("webdavErrorInvalidUrl");
            case "auth":
                return msg("webdavErrorAuth");
            case "notFound":
                return msg("webdavErrorNotFound");
            case "timeout":
                return msg("webdavErrorTimeout");
            case "network":
                return msg("webdavErrorNetwork");
            default:
                return msg("webdavErrorHttp", String(error.status ?? ""));
        }
    }
    return error instanceof Error ? error.message : String(error);
}
