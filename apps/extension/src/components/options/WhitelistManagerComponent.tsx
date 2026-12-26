import { Button, Space, Typography } from "antd";
import * as React from "react";
import Config from "../../config";
import OptionsThemeProvider from "./OptionsThemeProvider";
import WhitelistListComponent from "./WhitelistListComponent";

export interface WhitelistManagerProps {}

export interface WhitelistManagerState {}

class WhitelistManagerComponent extends React.Component<WhitelistManagerProps, WhitelistManagerState> {
    constructor(props: WhitelistManagerProps) {
        super(props);
        this.state = {};
    }

    render(): React.ReactElement {
        const channelCount = (Config.config.whitelistedChannels || []).length;

        return (
            <OptionsThemeProvider>
                <div className="bsb-manager-header" style={{ justifyContent: "space-between" }}>
                    <Space size={8} align="center" wrap>
                        <Typography.Text strong style={{ fontSize: 15 }}>
                            {chrome.i18n.getMessage("whitelistManagement")}
                        </Typography.Text>
                        <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                            {channelCount === 0
                                ? chrome.i18n.getMessage("whitelistCountZero")
                                : chrome.i18n.getMessage("whitelistCount").replace("{0}", channelCount.toString())}
                        </Typography.Text>
                    </Space>
                    {channelCount > 0 && (
                        <Button
                            size="small"
                            danger
                            className="option-button bsb-whitelist-clear"
                            onClick={this.clearWhitelist.bind(this)}
                        >
                            {chrome.i18n.getMessage("clearWhitelist")}
                        </Button>
                    )}
                </div>
                <WhitelistListComponent onChange={() => this.forceUpdate()} />
            </OptionsThemeProvider>
        );
    }

    clearWhitelist(): void {
        if (!confirm(chrome.i18n.getMessage("clearWhitelistConfirm"))) {
            return;
        }

        Config.config.whitelistedChannels = [];
        this.forceUpdate();
    }
}

export default WhitelistManagerComponent;
