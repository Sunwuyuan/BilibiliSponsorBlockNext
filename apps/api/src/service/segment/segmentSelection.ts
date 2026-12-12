import { partition } from "lodash";
import { ActionType, DBSegment } from "../../types/segments.model";
import { shuffleArray } from "../../utils/array";

export interface SegmentGroup {
    segments: DBSegment[];
    votes: number;
    locked: boolean;
    reputation: number;
}

interface VotableObject {
    votes: number;
    reputation: number;
    locked: boolean;
}

function getBestChoice<T extends VotableObject>(
    choices: T[],
    amountOfChoices: number,
    filterLocked = false,
    predicate?: (choice: T) => boolean,
): T[] {
    if (amountOfChoices >= choices.length) return choices;

    let forceIncludedChoices: T[] = [];
    let filteredChoices = choices;
    if (predicate) {
        [filteredChoices, forceIncludedChoices] = partition(choices, predicate);
        if (filterLocked && filteredChoices.some((value) => value.locked)) {
            filteredChoices = filteredChoices.filter((value) => value.locked);
        }
    }

    const choicesWithWeights = shuffleArray(
        filteredChoices.map((choice) => ({ ...choice, weight: choice.votes + choice.reputation })),
    ).sort((a, b) => b.weight - a.weight);

    if (amountOfChoices >= choicesWithWeights.length) return [...forceIncludedChoices, ...filteredChoices];
    return [...forceIncludedChoices, ...choicesWithWeights.slice(0, amountOfChoices)];
}

function splitPercentOverlap(groups: SegmentGroup[]): SegmentGroup[] {
    return groups.flatMap((group) => {
        const result: SegmentGroup[] = [];
        group.segments.forEach((segment) => {
            const bestGroup = result.find((candidateGroup) =>
                candidateGroup.segments.some((compareSegment) => {
                    const overlap =
                        Math.min(segment.endTime, compareSegment.endTime) - Math.max(segment.startTime, compareSegment.startTime);
                    const overallDuration =
                        Math.max(segment.endTime, compareSegment.endTime) - Math.min(segment.startTime, compareSegment.startTime);
                    const overlapPercent = overlap / overallDuration;

                    return (
                        (overlapPercent >= 0.1 &&
                            segment.actionType === compareSegment.actionType &&
                            segment.category === compareSegment.category) ||
                        (overlapPercent >= 0.6 &&
                            segment.actionType !== compareSegment.actionType &&
                            segment.category === compareSegment.category)
                    );
                }),
            );

            if (bestGroup) {
                bestGroup.segments.push(segment);
                bestGroup.votes += segment.votes;
                bestGroup.reputation += segment.reputation;
                bestGroup.locked ||= segment.locked;
            } else {
                result.push({
                    segments: [segment],
                    votes: segment.votes,
                    reputation: segment.reputation,
                    locked: segment.locked,
                });
            }
        });
        return result;
    });
}

export function buildSegmentGroups(segments: DBSegment[]): SegmentGroup[] {
    const overlappingGroups: SegmentGroup[] = [];
    let currentGroup: SegmentGroup;
    let cursor = -1;

    for (const segment of segments) {
        if (segment.startTime >= cursor) {
            currentGroup = { segments: [], votes: 0, reputation: 0, locked: false };
            overlappingGroups.push(currentGroup);
        }

        currentGroup.segments.push(segment);
        if (segment.votes > 0) currentGroup.votes += segment.votes;
        if (segment.reputation > 0) currentGroup.reputation += segment.reputation;
        if (segment.locked) currentGroup.locked = true;
        cursor = Math.max(cursor, segment.endTime);
    }

    const splitGroups = splitPercentOverlap(overlappingGroups);
    splitGroups.forEach((group) => {
        if (group.locked) group.segments = group.segments.filter((segment) => segment.locked);
        group.reputation /= group.segments.length;
    });
    return splitGroups;
}

export function chooseSegmentsFromGroups(groups: SegmentGroup[]): DBSegment[] {
    let chosenGroups = getBestChoice(groups, 1, true, (choice) => choice.segments[0].actionType === ActionType.Full);
    chosenGroups = getBestChoice(chosenGroups, 1, true, (choice) => choice.segments[0].actionType === ActionType.Poi);
    return chosenGroups.map((group) => getBestChoice(group.segments, 1)[0]);
}
