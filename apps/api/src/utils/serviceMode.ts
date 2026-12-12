import { RuntimeMode, SBSConfig, ServiceRole } from "../types/config.model";

const supportedModes = new Set<RuntimeMode>([
    "",
    "development",
    "test",
    "production",
    "mirror",
    "community-mirror",
    "init-db-and-exit",
]);

export function getServiceRole(mode: RuntimeMode | string): ServiceRole {
    if (mode === "mirror") return "mirror";
    if (mode === "community-mirror") return "community-mirror";
    return "primary";
}

export function isMirrorMode(mode: RuntimeMode | string): boolean {
    return getServiceRole(mode) !== "primary";
}

export function applyServiceMode(config: SBSConfig): void {
    if (!supportedModes.has(config.mode)) {
        throw new Error(`Unsupported service mode: ${config.mode}`);
    }

    if (!isMirrorMode(config.mode)) return;

    // Mirror safety must follow from mode alone. Do not rely on every operator
    // remembering the same group of independent settings.
    config.readOnly = true;
    config.createDatabaseIfNotExist = false;
    config.userCounterURL = null;

    if (config.crons) config.crons.enabled = false;
    if (config.dumpDatabase) config.dumpDatabase.enabled = false;
    if (config.cloudflareCache) config.cloudflareCache.enabled = false;
}
