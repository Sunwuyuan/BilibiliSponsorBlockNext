import { SBRecord } from "../../types/lib.model";
import { ActionType, DBSegment, Service, VideoID, VideoIDHash, VideoLabel } from "../../types/segments.model";
import { getSegmentsByHash, getSegmentsByVideoID, getVideoLabelsByHash as getCachedLabelsByHash } from "./segmentCache";
import { isPubliclyVisible } from "./segmentVisibility";
import { getCategoryDefinition, supportsCategoryAction } from "../../config/categories";

interface VideoLabelHashData {
    segments: Pick<VideoLabel, "cid" | "category">[];
}

function toVideoLabels(segments: DBSegment[]): VideoLabel[] {
    return segments.map((segment) => ({
        cid: segment.cid,
        category: segment.category,
        UUID: segment.UUID,
        locked: segment.locked,
        votes: segment.votes,
        videoDuration: segment.videoDuration,
    }));
}

export function chooseVideoLabel(segments: DBSegment[]): VideoLabel[] {
    const byCid = new Map<string, DBSegment[]>();
    for (const segment of segments) {
        const pageSegments = byCid.get(segment.cid) ?? [];
        pageSegments.push(segment);
        byCid.set(segment.cid, pageSegments);
    }
    return [...byCid.values()].flatMap(choosePageLabel);
}

function choosePageLabel(segments: DBSegment[]): VideoLabel[] {
    let choices = segments.filter(
        (segment) =>
            segment.actionType === ActionType.Full &&
            supportsCategoryAction(segment.category, ActionType.Full) &&
            isPubliclyVisible(segment),
    );
    if (choices.length <= 1) return toVideoLabels(choices);

    const locked = choices.filter((segment) => segment.locked);
    if (locked.length > 0) choices = locked;
    if (choices.length === 1) return toVideoLabels(choices);

    choices.sort(
        (left, right) => getCategoryDefinition(left.category).fullVideoPriority - getCategoryDefinition(right.category).fullVideoPriority,
    );
    return toVideoLabels(choices.slice(0, 1));
}

export async function queryVideoLabelsByVideoID(videoID: VideoID, service: Service): Promise<VideoLabel[]> {
    return chooseVideoLabel(await getSegmentsByVideoID(videoID, service));
}

export function queryVideoLabelsByHash(hashedVideoIDPrefix: VideoIDHash, service: Service): Promise<SBRecord<VideoID, VideoLabelHashData>> {
    const fetchLabels = async () => {
        const labels: SBRecord<VideoID, VideoLabelHashData> = {};
        const segmentsByVideo = new Map<VideoID, DBSegment[]>();
        for (const segment of await getSegmentsByHash(hashedVideoIDPrefix, service)) {
            const segments = segmentsByVideo.get(segment.videoID) ?? [];
            segments.push(segment);
            segmentsByVideo.set(segment.videoID, segments);
        }

        for (const [videoID, segments] of segmentsByVideo) {
            const selected = chooseVideoLabel(segments);
            if (selected.length > 0) {
                labels[videoID] = {
                    segments: selected.map(({ cid, category }) => ({ cid, category })),
                };
            }
        }
        return labels;
    };

    return getCachedLabelsByHash(hashedVideoIDPrefix, service, fetchLabels);
}
