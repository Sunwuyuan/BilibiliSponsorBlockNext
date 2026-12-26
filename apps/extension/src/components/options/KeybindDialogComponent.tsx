import { Alert, Button, Space, Typography } from "antd";
import * as React from "react";
import { ChangeEvent } from "react";
import Config from "../../config";
import { Keybind, formatKey, keybindEquals } from "../../config/config";
import OptionsThemeProvider from "./OptionsThemeProvider";

export interface KeybindDialogProps {
    option: string;
    closeListener: (updateWith: Keybind | null) => void;
}

export interface KeybindDialogState {
    key: Keybind;
    error: ErrorMessage | null;
}

interface ErrorMessage {
    message: string;
    blocking: boolean;
}

class KeybindDialogComponent extends React.Component<KeybindDialogProps, KeybindDialogState> {
    constructor(props: KeybindDialogProps) {
        super(props);
        this.state = {
            key: {
                key: null,
                code: null,
                ctrl: false,
                alt: false,
                shift: false,
            },
            error: null,
        };
    }

    render(): React.ReactElement {
        const saveDisabled = Boolean(this.state.error?.blocking || this.state.key.key == null);
        return (
            <OptionsThemeProvider>
                <div className="blocker" onClick={() => this.props.closeListener(null)}></div>
                <div className="dialog" role="dialog" aria-modal="true">
                    <Typography.Title level={5} style={{ marginTop: 0, marginBottom: 8 }}>
                        设置快捷键
                    </Typography.Title>
                    <div id="change-keybind-description" className="bsb-dialog-desc">
                        {chrome.i18n.getMessage("keybindDescription")}
                    </div>
                    <div id="change-keybind-settings" className="bsb-keybind-capture-row">
                        <div id="change-keybind-modifiers" className="bsb-keybind-modifiers">
                            <label className="bsb-modifier-option" htmlFor="change-keybind-ctrl">
                                <input
                                    id="change-keybind-ctrl"
                                    type="checkbox"
                                    onChange={this.keybindModifierChecked}
                                />
                                <span>Ctrl</span>
                            </label>
                            <label className="bsb-modifier-option" htmlFor="change-keybind-alt">
                                <input id="change-keybind-alt" type="checkbox" onChange={this.keybindModifierChecked} />
                                <span>Alt</span>
                            </label>
                            <label className="bsb-modifier-option" htmlFor="change-keybind-shift">
                                <input
                                    id="change-keybind-shift"
                                    type="checkbox"
                                    onChange={this.keybindModifierChecked}
                                />
                                <span>Shift</span>
                            </label>
                        </div>
                        <div className="key bsb-key-preview">
                            {this.state.key.key ? formatKey(this.state.key.key) : "等待按键…"}
                        </div>
                    </div>
                    {this.state.error?.message && (
                        <div id="change-keybind-error" style={{ marginBottom: 14 }}>
                            <Alert
                                type={this.state.error.blocking ? "error" : "warning"}
                                showIcon
                                message={this.state.error.message}
                            />
                        </div>
                    )}
                    <div id="change-keybind-buttons" className="bsb-dialog-footer">
                        <Space size={8}>
                            <Button
                                className="option-button cancel-button"
                                onClick={() => this.props.closeListener(null)}
                            >
                                {chrome.i18n.getMessage("cancel")}
                            </Button>
                            <Button
                                type="primary"
                                disabled={saveDisabled}
                                className={"option-button save-button" + (saveDisabled ? " disabled" : "")}
                                onClick={() => this.save()}
                            >
                                {chrome.i18n.getMessage("save")}
                            </Button>
                        </Space>
                    </div>
                </div>
            </OptionsThemeProvider>
        );
    }

    componentDidMount(): void {
        parent.document.addEventListener("keydown", this.keybindKeyPressed);
        document.addEventListener("keydown", this.keybindKeyPressed);
    }

    componentWillUnmount(): void {
        parent.document.removeEventListener("keydown", this.keybindKeyPressed);
        document.removeEventListener("keydown", this.keybindKeyPressed);
    }

    keybindKeyPressed = (e: KeyboardEvent): void => {
        if (!e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.getModifierState("AltGraph")) {
            if (e.code === "Escape") {
                this.props.closeListener(null);
                return;
            }

            this.setState(
                {
                    key: {
                        key: e.key,
                        code: e.code,
                        ctrl: this.state.key.ctrl,
                        alt: this.state.key.alt,
                        shift: this.state.key.shift,
                    },
                },
                () => this.setState({ error: this.isKeybindAvailable() }),
            );
        }
    };

    keybindModifierChecked = (e: ChangeEvent<HTMLInputElement>): void => {
        const id = e.target.id;
        const val = e.target.checked;

        this.setState(
            {
                key: {
                    key: this.state.key.key,
                    code: this.state.key.code,
                    ctrl: id === "change-keybind-ctrl" ? val : this.state.key.ctrl,
                    alt: id === "change-keybind-alt" ? val : this.state.key.alt,
                    shift: id === "change-keybind-shift" ? val : this.state.key.shift,
                },
            },
            () => this.setState({ error: this.isKeybindAvailable() }),
        );
    };

    isKeybindAvailable(): ErrorMessage | null {
        if (this.state.key.key == null) return null;

        let bilibiliShortcuts: Keybind[];
        if (/[a-zA-Z0-9,.+\-\][:]/.test(this.state.key.key)) {
            bilibiliShortcuts = [
                { key: "q" },
                { key: "w" },
                { key: "e" },
                { key: "r" },
                { key: "ArrowRight" },
                { key: "ArrowLeft" },
                { key: "ArrowUp" },
                { key: "ArrowDown" },
                { key: "f" },
                { key: "m" },
                { key: "d" },
                { key: "]" },
                { key: "[" },
            ];
        } else {
            bilibiliShortcuts = [
                { key: null, code: "KeyQ" },
                { key: null, code: "KeyW" },
                { key: null, code: "KeyE" },
                { key: null, code: "KeyR" },
                { key: null, code: "KeyF" },
                { key: null, code: "Comma" },
                { key: null, code: "Period" },
                { key: null, code: "Space" },
                { key: null, code: "KeyM" },
                { key: null, code: "KeyD" },
                { key: null, code: "Minus" },
                { key: null, code: "BracketLeft" },
                { key: null, code: "BracketRight" },
            ];
        }

        for (const shortcut of bilibiliShortcuts) {
            if (this.equals(shortcut))
                return { message: chrome.i18n.getMessage("bilibiliKeybindWarning"), blocking: false };
        }

        if (
            (this.props.option !== "skipKeybind" && this.equals(Config.config["skipKeybind"])) ||
            (this.props.option !== "skipToHighlightKeybind" && this.equals(Config.config["skipToHighlightKeybind"])) ||
            (this.props.option !== "nextSegmentKeybind" && this.equals(Config.config["nextSegmentKeybind"])) ||
            (this.props.option !== "previousSegmentKeybind" && this.equals(Config.config["previousSegmentKeybind"])) ||
            (this.props.option !== "submitKeybind" && this.equals(Config.config["submitKeybind"])) ||
            (this.props.option !== "actuallySubmitKeybind" && this.equals(Config.config["actuallySubmitKeybind"])) ||
            (this.props.option !== "previewKeybind" && this.equals(Config.config["previewKeybind"])) ||
            (this.props.option !== "closeSkipNoticeKeybind" && this.equals(Config.config["closeSkipNoticeKeybind"])) ||
            (this.props.option !== "startSponsorKeybind" && this.equals(Config.config["startSponsorKeybind"]))
        )
            return { message: chrome.i18n.getMessage("keyAlreadyUsed"), blocking: true };

        return null;
    }

    equals(other: Keybind): boolean {
        return keybindEquals(this.state.key, other);
    }

    save(): void {
        if (this.state.key.key != null && !this.state.error?.blocking) {
            Config.config[this.props.option] = this.state.key;
            this.props.closeListener(this.state.key);
        }
    }
}

export default KeybindDialogComponent;
