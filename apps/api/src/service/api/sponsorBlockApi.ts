import axios, { AxiosError } from "axios";
import { Segment, SegmentUUID } from "../../types/segments.model";
import { Logger } from "../../utils/logger";
import { getCategoryDefinition, getSponsorBlockCategories, supportsCategoryAction } from "../../config/categories";

export async function getYoutubeSegments(ytbID: string, requiredSegments: SegmentUUID[] = [], timeout = 10000): Promise<Segment[] | null> {
    Logger.info(`Getting segments from the SB service: ${ytbID}`);
    const categories = getSponsorBlockCategories();
    if (categories.length === 0) return [];
    const params = {
        videoID: ytbID,
        categories: JSON.stringify(categories),
        actionTypes: JSON.stringify([...new Set(categories.flatMap((name) => [...getCategoryDefinition(name).actions]))]),
        requiredSegments: `[${requiredSegments.map((id) => `"${id}"`).join(",")}]`,
    };
    try {
        const res = await axios.get(`https://sponsor.ajay.app/api/skipSegments`, { params: params, timeout: timeout });
        return Array.isArray(res?.data)
            ? res.data.filter(
                  (segment: Segment) =>
                      categories.includes(segment.category) && supportsCategoryAction(segment.category, segment.actionType),
              )
            : res?.data;
    } catch (error) {
        const axiosError = error as AxiosError;
        if (axiosError.response && axiosError.response.status == 404) {
            Logger.info(`No segments found from SB service: ${ytbID}`);
            return [];
        }
        Logger.error(`Cannot get segments from the SB service ${ytbID}`);
        Logger.error(axiosError.message);
        return null;
    }
}
