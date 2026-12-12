import { findSegmentsForSearch } from "../../dao/segmentRepository";
import { ActionType, Category, DBSegment, Service, SortableFields, VideoID } from "../../types/segments.model";

export interface SegmentSearchSpec {
    videoID: VideoID;
    service: Service;
    categories: Category[];
    actionTypes: ActionType[];
    page: number;
    limit: number;
    sortBy: SortableFields;
    sortDir: string;
    minVotes: number;
    maxVotes: number;
    minViews: number;
    maxViews: number;
    locked: boolean;
    hidden: boolean;
    ignored: boolean;
}

export interface SegmentSearchResult {
    segmentCount: number;
    page: number;
    segments: DBSegment[];
}

export async function searchSegments(spec: SegmentSearchSpec): Promise<SegmentSearchResult | null> {
    const segments = await findSegmentsForSearch(spec.videoID, spec.service);
    if (!segments?.length) return null;

    const filteredSegments = segments.filter(
        (segment) =>
            !(
                segment.votes < spec.minVotes ||
                segment.votes > spec.maxVotes ||
                segment.views < spec.minViews ||
                segment.views > spec.maxViews ||
                (!spec.locked && segment.locked) ||
                (!spec.hidden && segment.hidden) ||
                (!spec.ignored && (segment.votes <= -2 || segment.hidden || segment.shadowHidden)) ||
                (spec.categories.length > 0 && !spec.categories.includes(segment.category)) ||
                !spec.actionTypes.includes(segment.actionType)
            ),
    );

    if (spec.sortBy !== SortableFields.timeSubmitted) {
        filteredSegments.sort((a, b) => {
            const key = spec.sortDir === "desc" ? 1 : -1;
            if (a[spec.sortBy] < b[spec.sortBy]) return key;
            if (a[spec.sortBy] > b[spec.sortBy]) return -key;
            return 0;
        });
    }

    const startIndex = spec.page * spec.limit;
    return {
        segmentCount: filteredSegments.length,
        page: spec.page,
        segments: filteredSegments.slice(startIndex, startIndex + spec.limit),
    };
}
