import { DBSegment, HashedIP, HiddenType, Visibility } from "../../types/segments.model";

export function passesPublicSegmentState(segment: DBSegment): boolean {
    return segment.hidden === HiddenType.Show && segment.votes > -2;
}

export function isPubliclyVisible(segment: DBSegment): boolean {
    return passesPublicSegmentState(segment) && segment.shadowHidden === Visibility.VISIBLE;
}

export function belongsToRequester(segmentIPs: { hashedIP: HashedIP }[], requesterHashedIP: HashedIP): boolean {
    return segmentIPs.some((entry) => entry.hashedIP === requesterHashedIP);
}
