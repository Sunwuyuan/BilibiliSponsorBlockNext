import { Button, Empty, Input, Typography } from "antd";
import * as React from "react";
import Config from "../../config";

export interface WhitelistListProps {
    onChange: () => void;
}

export interface WhitelistListState {
    query: string;
}

class WhitelistListComponent extends React.Component<WhitelistListProps, WhitelistListState> {
    constructor(props: WhitelistListProps) {
        super(props);
        this.state = { query: "" };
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

        const query = this.state.query.trim().toLowerCase();
        const matches = whitelistedChannels.filter(
            ({ name, id }) => String(id).includes(query) || name?.toLowerCase().includes(query),
        );
        return (
            <>
                <Input
                    type="search"
                    allowClear
                    placeholder={chrome.i18n.getMessage("whitelistSearch")}
                    aria-label={chrome.i18n.getMessage("whitelistSearch")}
                    value={this.state.query}
                    onChange={(event) => this.setState({ query: event.target.value })}
                />
                {matches.length === 0 && (
                    <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={chrome.i18n.getMessage("whitelistNoResults")}
                    />
                )}
                <ul className="bsb-whitelist-grid">
                    {matches.map(({ id, name }) => (
                        <li key={id}>
                            <Typography.Link
                                href={`https://space.bilibili.com/${id}`}
                                target="_blank"
                                rel="noopener noreferrer"
                            >
                                {name || id}
                                <small>UID {id}</small>
                            </Typography.Link>
                            <Button
                                size="small"
                                danger
                                className="option-button"
                                onClick={() => this.removeChannel(id)}
                            >
                                {chrome.i18n.getMessage("whitelistRemove")}
                            </Button>
                        </li>
                    ))}
                </ul>
            </>
        );
    }

    removeChannel(channelId: string): void {
        if (!confirm(chrome.i18n.getMessage("removeFromWhitelistConfirm"))) {
            return;
        }

        let whitelistedChannels = Config.config.whitelistedChannels || [];
        whitelistedChannels = whitelistedChannels.filter((ch) => ch.id !== channelId);
        Config.config.whitelistedChannels = whitelistedChannels;

        this.props.onChange();
    }
}

export default WhitelistListComponent;
