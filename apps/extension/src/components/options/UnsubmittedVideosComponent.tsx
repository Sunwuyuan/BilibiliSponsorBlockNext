import { Button, Empty, Space, Typography } from "antd";
import * as React from "react";
import Config from "../../config";
import OptionsThemeProvider from "./OptionsThemeProvider";
import UnsubmittedVideoListComponent from "./UnsubmittedVideoListComponent";

export interface UnsubmittedVideosProps {}

export interface UnsubmittedVideosState {
    tableVisible: boolean;
}

class UnsubmittedVideosComponent extends React.Component<UnsubmittedVideosProps, UnsubmittedVideosState> {
    constructor(props: UnsubmittedVideosProps) {
        super(props);

        this.state = {
            tableVisible: true,
        };
    }

    render(): React.ReactElement {
        const videoCount = Object.keys(Config.local.unsubmittedSegments).length;
        const segmentCount = Object.values(Config.local.unsubmittedSegments).reduce(
            (acc: number, vid: Array<unknown>) => acc + vid.length,
            0,
        );

        const summary =
            segmentCount === 0
                ? chrome.i18n.getMessage("unsubmittedSegmentCountsZero")
                : chrome.i18n
                      .getMessage("unsubmittedSegmentCounts")
                      .replace(
                          "{0}",
                          `${segmentCount} ${chrome.i18n.getMessage(
                              "unsubmittedSegments" + (segmentCount === 1 ? "Singular" : "Plural"),
                          )}`,
                      )
                      .replace(
                          "{1}",
                          `${videoCount} ${chrome.i18n.getMessage(
                              "videos" + (videoCount === 1 ? "Singular" : "Plural"),
                          )}`,
                      );

        return (
            <OptionsThemeProvider>
                <div className="bsb-manager-header" style={{ justifyContent: "space-between" }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                        {summary}
                    </Typography.Text>
                    <Space size={8} wrap>
                        {videoCount > 0 && (
                            <Button
                                size="small"
                                className="option-button"
                                onClick={() => this.setState({ tableVisible: !this.state.tableVisible })}
                            >
                                {chrome.i18n.getMessage(
                                    this.state.tableVisible ? "hideUnsubmittedSegments" : "showUnsubmittedSegments",
                                )}
                            </Button>
                        )}
                        <Button
                            size="small"
                            danger
                            disabled={segmentCount === 0}
                            className="option-button"
                            onClick={this.clearAllSegments}
                        >
                            {chrome.i18n.getMessage("clearUnsubmittedSegments")}
                        </Button>
                    </Space>
                </div>
                {videoCount === 0 ? (
                    <div className="bsb-empty-block">
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={summary} />
                    </div>
                ) : (
                    this.state.tableVisible && <UnsubmittedVideoListComponent />
                )}
            </OptionsThemeProvider>
        );
    }

    clearAllSegments(): void {
        if (confirm(chrome.i18n.getMessage("clearUnsubmittedSegmentsConfirm"))) {
            Config.local.unsubmittedSegments = {};
            Config.local!.videoPageCidMap = {};
        }
    }
}

export default UnsubmittedVideosComponent;
