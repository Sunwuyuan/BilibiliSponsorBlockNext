import { execSync } from "child_process";
const gitCommand = "git rev-parse HEAD";

export const getCommit = (): string => process.env.BSB_GIT_COMMIT || execSync(gitCommand).toString().trim();
