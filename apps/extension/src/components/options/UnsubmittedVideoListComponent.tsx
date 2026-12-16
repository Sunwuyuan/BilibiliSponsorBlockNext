import * as React from "react";

import Config from "../../config";
import UnsubmittedVideoListItem from "./UnsubmittedVideoListItem";

export interface UnsubmittedVideoListProps {}

export interface UnsubmittedVideoListState {}

class UnsubmittedVideoListComponent extends React.Component<UnsubmittedVideoListProps, UnsubmittedVideoListState> {
    constructor(props: UnsubmittedVideoListProps) {
        super(props);
        this.state = {};
    }

    render(): React.ReactElement {
        if (Object.keys(Config.local.unsubmittedSegments).length === 0) return <></>;

        return (
            <div className="bsb-table-scroll" style={{ marginTop: 12 }}>
                <table id="unsubmittedVideosList" className="categoryChooserTable bsb-clean-table">
                    <thead>
                        <tr id="UnsubmittedVideosListHeader" className="categoryTableElement categoryTableHeader">
                            <th id="UnsubmittedVideoID">{chrome.i18n.getMessage("videoID")}</th>
                            <th id="UnsubmittedSegmentCount" style={{ width: 100 }}>
                                {chrome.i18n.getMessage("segmentCount")}
                            </th>
                            <th id="UnsubmittedVideoActions" style={{ width: 260 }}>
                                {chrome.i18n.getMessage("actions")}
                            </th>
                        </tr>
                    </thead>
                    <tbody>{this.getUnsubmittedVideos()}</tbody>
                </table>
            </div>
        );
    }

    getUnsubmittedVideos(): JSX.Element[] {
        return Object.keys(Config.local.unsubmittedSegments).map((videoID) => (
            <UnsubmittedVideoListItem videoID={videoID} key={videoID} />
        ));
    }
}

export default UnsubmittedVideoListComponent;
