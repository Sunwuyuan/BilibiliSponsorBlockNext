import { Button, Empty, Typography } from "antd";
import * as React from "react";
import Config from "../../config";

export interface WhitelistListProps {}

export interface WhitelistListState {}

class WhitelistListComponent extends React.Component<WhitelistListProps, WhitelistListState> {
    constructor(props: WhitelistListProps) {
        super(props);
        this.state = {};
    }

    render(): React.ReactElement {
        const whitelistedChannels = Config.config.whitelistedChannels || [];

        if (whitelistedChannels.length === 0) {
            return (
                <div className="bsb-empty-block">
                    <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={chrome.i18n.getMessage("whitelistEmptyHint")}
                    />
                </div>
            );
        }

        return (
            <div className="bsb-table-scroll" style={{ maxHeight: 320, overflowY: "auto", marginTop: 12 }}>
                <table className="categoryChooserTable bsb-clean-table">
                    <thead>
                        <tr className="categoryTableElement categoryTableHeader">
                            <th>{chrome.i18n.getMessage("whitelistUploaderName")}</th>
                            <th>{chrome.i18n.getMessage("whitelistUploaderId")}</th>
                            <th style={{ width: 96 }}>{chrome.i18n.getMessage("whitelistActions")}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {whitelistedChannels.map((channel) => (
                            <tr key={channel.id} className="categoryTableElement">
                                <td>
                                    <Typography.Link
                                        href={`https://space.bilibili.com/${channel.id}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    >
                                        {channel.name}
                                    </Typography.Link>
                                </td>
                                <td>
                                    <Typography.Text code>{channel.id}</Typography.Text>
                                </td>
                                <td>
                                    <Button
                                        size="small"
                                        danger
                                        className="option-button"
                                        onClick={() => this.removeChannel(channel.id)}
                                    >
                                        {chrome.i18n.getMessage("whitelistRemove")}
                                    </Button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        );
    }

    removeChannel(channelId: string): void {
        if (!confirm(chrome.i18n.getMessage("removeFromWhitelistConfirm"))) {
            return;
        }

        let whitelistedChannels = Config.config.whitelistedChannels || [];
        whitelistedChannels = whitelistedChannels.filter((ch) => ch.id !== channelId);
        Config.config.whitelistedChannels = whitelistedChannels;

        this.forceUpdate();
    }
}

export default WhitelistListComponent;
