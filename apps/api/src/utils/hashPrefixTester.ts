import { config } from "../config";

const minimumPrefix = "4";
const maximumPrefix = config.maximumPrefix || "32"; // Half the hash.

const prefixChecker = new RegExp(`^[\\da-f]{${minimumPrefix},${maximumPrefix}}$`, "i");

export function hashPrefixTester(prefix: string): boolean {
    return prefixChecker.test(prefix);
}
