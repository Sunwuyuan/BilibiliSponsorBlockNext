import { Button, Space, Tag, Typography } from "antd";
import * as React from "react";

import Config from "../../config";
import { showMessage } from "../../render/MessageNotice";
import { NewVideoID } from "../../types";
import { buildVideoUrl, exportTimes, exportTimesAsHashParam, removePageCidMap } from "../../utils/exporter";

export interface UnsubmittedVideosListItemProps {
    videoID: string;
    children?: React.ReactNode;
}

export interface UnsubmittedVideosListItemState {}

class UnsubmittedVideoListItem extends React.Component<UnsubmittedVideosListItemProps, UnsubmittedVideosListItemState> {
    constructor(props: UnsubmittedVideosListItemProps) {
        super(props);
        this.state = {};
    }

    render(): React.ReactElement {
        const segmentCount = Config.local.unsubmittedSegments[this.props.videoID]?.length ?? 0;

        return (
            <tr id={this.props.videoID + "UnsubmittedSegmentsRow"} className="categoryTableElement">
                <td id={this.props.videoID + "UnsubmittedVideoID"} className="categoryTableLabel">
                    <Typography.Link
                        href={buildVideoUrl(this.props.videoID as NewVideoID)}
                        target="_blank"
                        rel="noreferrer"
                    >
                        {this.props.videoID}
                    </Typography.Link>
                </td>

                <td id={this.props.videoID + "UnsubmittedSegmentCount"}>
                    <Tag>{segmentCount}</Tag>
                </td>

                <td id={this.props.videoID + "UnsubmittedVideoActions"}>
                    <Space size={6} wrap>
                        <Button
                            size="small"
                            id={this.props.videoID + "ExportSegmentsAction"}
                            className="option-button"
                            onClick={this.exportSegments.bind(this)}
                        >
                            {chrome.i18n.getMessage("exportSegments")}
                        </Button>
                        <Button
                            size="small"
                            id={this.props.videoID + "ExportSegmentsAsURLAction"}
                            className="option-button"
                            onClick={this.exportSegmentsAsURL.bind(this)}
                        >
                            {chrome.i18n.getMessage("exportSegmentsAsURL")}
                        </Button>
                        <Button
                            size="small"
                            danger
                            id={this.props.videoID + "ClearSegmentsAction"}
                            className="option-button"
                            onClick={this.clearSegments.bind(this)}
                        >
                            {chrome.i18n.getMessage("clearTimes")}
                        </Button>
                    </Space>
                </td>
            </tr>
        );
    }

    clearSegments(): void {
        if (confirm(chrome.i18n.getMessage("clearThis"))) {
            delete Config.local.unsubmittedSegments[this.props.videoID];
            Config.forceLocalUpdate("unsubmittedSegments");
            removePageCidMap(this.props.videoID as NewVideoID);
        }
    }

    exportSegments(): void {
        this.copyToClipboard(exportTimes(Config.local.unsubmittedSegments[this.props.videoID]));
    }

    exportSegmentsAsURL(): void {
        this.copyToClipboard(
            `${buildVideoUrl(this.props.videoID as NewVideoID)}${exportTimesAsHashParam(
                Config.local.unsubmittedSegments[this.props.videoID],
            )}`,
        );
    }

    copyToClipboard(text: string): void {
        navigator.clipboard
            .writeText(text)
            .then(() => {
                showMessage(chrome.i18n.getMessage("CopiedExclamation"), "success");
            })
            .catch(() => {
                showMessage(chrome.i18n.getMessage("copyDebugInformationFailed"), "error");
            });
    }
}

export default UnsubmittedVideoListItem;
