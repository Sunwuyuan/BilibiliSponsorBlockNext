import { AID, BVID, CID, NewVideoID } from "../types";
import { waitFor } from "../utils/";
import { matchesVideoInfoQuery, normalizeBvidFromManifest, VideoInfoQuery } from "../utils/videoIdUtils";

export type PlayerManifest = { aid: AID | null; cid: CID | null; bvid: BVID | null; p: number };

export function readPlayerManifest(): PlayerManifest | null {
    try {
        return window?.player?.getManifest?.() ?? null;
    } catch {
        return null;
    }
}

export function readInitialStateVideoInfo(query?: VideoInfoQuery): PlayerManifest | null {
    const initialState = window?.__INITIAL_STATE__ as
        | (typeof window.__INITIAL_STATE__ & {
              p?: number | string;
              toBvid?: BVID | null;
              videoData?: { cid?: CID | null; pages?: Array<{ page?: number; cid?: CID }> };
              videoInfo?: {
                  aid?: AID | null;
                  bvid?: BVID | null;
                  cid?: CID | null;
                  pages?: Array<{ page?: number; cid?: CID }>;
              };
          })
        | undefined;
    if (!initialState) {
        return null;
    }

    const rawUrlPage = Number(new URL(window.location.href).searchParams.get("p") ?? 1);
    const fallbackUrlPage = Number.isInteger(rawUrlPage) && rawUrlPage > 0 ? rawUrlPage : 1;
    const targetPage = query?.expectedPage && query.expectedPage > 0 ? query.expectedPage : fallbackUrlPage;
    const statePage = Number(initialState.p);

    const mainBvid = normalizeBvidFromManifest({
        aid: initialState.aid ?? null,
        bvid: initialState.bvid ?? null,
    });
    const festivalBvid = normalizeBvidFromManifest({
        aid: initialState.videoInfo?.aid ?? null,
        bvid: initialState.videoInfo?.bvid ?? initialState.toBvid ?? null,
    });

    const candidates: Array<{
        aid: AID | null;
        bvid: BVID | null;
        pages?: Array<{ page?: number; cid?: CID }>;
        directCid?: CID | null;
    }> = [];

    if (mainBvid) {
        candidates.push({
            aid: initialState.aid ?? null,
            bvid: mainBvid,
            pages: initialState.videoData?.pages,
            directCid: initialState.cid ?? initialState.videoData?.cid ?? null,
        });
    }
    if (festivalBvid) {
        candidates.push({
            aid: initialState.videoInfo?.aid ?? null,
            bvid: festivalBvid,
            pages: initialState.videoInfo?.pages,
            directCid: initialState.videoInfo?.cid ?? null,
        });
    }

    for (const branch of candidates) {
        if (query?.expectedBvid && branch.bvid !== query.expectedBvid) {
            continue;
        }

        const pageEntry = Array.isArray(branch.pages)
            ? branch.pages.find((item) => Number(item?.page) === targetPage)
            : undefined;
        const resolvedCid =
            pageEntry?.cid ?? (targetPage === 1 || statePage === targetPage ? (branch.directCid ?? null) : null);

        if (matchesVideoInfoQuery({ bvid: branch.bvid, cid: resolvedCid, p: targetPage }, query)) {
            return {
                aid: branch.aid,
                cid: resolvedCid,
                bvid: branch.bvid,
                p: targetPage,
            };
        }
    }

    return null;
}

export function readInitialStateVideoID(query?: VideoInfoQuery): NewVideoID | null {
    if (query && !query.expectedBvid && query.excludeVideoID) {
        return null;
    }
    const info = readInitialStateVideoInfo(query);
    if (!info?.bvid || !info.cid) {
        return null;
    }
    return `${info.bvid}+${info.cid}` as NewVideoID;
}

export async function getPlayerManifest(query?: VideoInfoQuery, timeout = 2500): Promise<PlayerManifest | null> {
    const readMatchingManifest = (): PlayerManifest | null => {
        const manifest = readPlayerManifest();
        if (!manifest) {
            return null;
        }
        const bvid = normalizeBvidFromManifest(manifest);
        if (!matchesVideoInfoQuery({ bvid, cid: manifest.cid ?? null, p: manifest.p }, query)) {
            return null;
        }
        return manifest;
    };

    const existingManifest = readMatchingManifest();
    if (existingManifest) {
        return existingManifest;
    }

    try {
        return await waitFor(() => readMatchingManifest(), timeout, 50);
    } catch {
        return readInitialStateVideoInfo(query);
    }
}
