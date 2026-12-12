import { VoteType } from "../../types/segments.model";

export function getVoteIncrement(type: number): number | null {
    if (type === VoteType.Upvote) return 1;
    if (type === VoteType.Downvote) return -1;
    if (type === VoteType.Undo) return 0;
    return null;
}

export function getStoredVoteIncrement(type?: number): number {
    if (type === VoteType.Upvote) return 1;
    if (type === VoteType.Downvote) return -1;
    if (type === VoteType.Undo || type === undefined) return 0;
    return type < 0 ? type : 0;
}

export function getPrivilegedVoteIncrement(
    increment: number,
    currentVotes: number,
    previousIncrement: number,
    privileged: boolean
): number {
    return privileged && increment < 0 ? -(currentVotes + 2 - previousIncrement) : increment;
}

export function shouldChangeCategory(
    privileged: boolean,
    isOwnSubmission: boolean,
    nextCategoryCount: number,
    currentCategoryCount: number,
    submissionVotes: number
): boolean {
    return privileged
        || isOwnSubmission
        || nextCategoryCount - currentCategoryCount >= Math.max(Math.ceil(submissionVotes / 2), 2);
}
