/** @jest-environment jsdom */
import * as React from "react";
import { createRoot } from "react-dom/client";
import Config from "../src/config";
import SubmitBox from "../src/popup/SubmitBox";
import type { NewVideoID, SponsorTime } from "../src/types";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: { configLocalListeners: [], local: { unsubmittedSegments: {} } },
}));

test("deleting a draft in another view resets the open popup and unmount removes its listener", () => {
    Object.assign(globalThis, {
        IS_REACT_ACT_ENVIRONMENT: true,
        chrome: { i18n: { getMessage: (key: string) => key } },
    });
    const videoID = "BV1test+1" as NewVideoID;
    Config.local.unsubmittedSegments[videoID] = [{ segment: [10] } as SponsorTime];
    const container = document.createElement("div");
    const root = createRoot(container);
    const ref = React.createRef<SubmitBox>();
    React.act(() => root.render(<SubmitBox ref={ref} sendTabMessage={jest.fn()} />));
    React.act(() => ref.current.setState({ currentVideoID: videoID, showSubmitBox: true }));
    expect(container.querySelector("button").textContent).toBe("sponsorEnd");
    expect(container.querySelector("#submitTimes")).not.toBeNull();
    Config.local.unsubmittedSegments = {};
    React.act(() => {
        for (const listener of Config.configLocalListeners) listener({ unsubmittedSegments: { newValue: {} } });
    });
    expect(container.querySelector("button").textContent).toBe("sponsorStart");
    expect(container.querySelector("#submitTimes")).toBeNull();
    React.act(() => root.unmount());
    expect(Config.configLocalListeners).toHaveLength(0);
});
