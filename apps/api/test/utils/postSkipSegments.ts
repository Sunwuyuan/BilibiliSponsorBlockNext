import { client } from "./httpClient";

export type Segment = {
    segment: number[];
    category: string;
    actionType?: string;
    description?: string;
};

const endpoint = "/api/skipSegments";

export const postSkipSegmentJSON = (data: Record<string, unknown>) =>
    client({
        method: "POST",
        url: endpoint,
        data,
    });

export const postSkipSegmentParam = (params: Record<string, unknown>) =>
    client({
        method: "POST",
        url: endpoint,
        params,
    });

export const convertSingleToDBFormat = (segment: Segment) => ({
    startTime: segment.segment[0],
    endTime: segment.segment[1],
    category: segment.category,
});

export const convertMultipleToDBFormat = (segments: Segment[]) => segments.map((segment) => convertSingleToDBFormat(segment));
