import { Button, Space, Typography } from "antd";
import * as React from "react";
import Config from "../../config";
import OptionsThemeProvider from "./OptionsThemeProvider";
import {
    DynamicSponsorRegexRule,
    SPONSOR_REGEX_FLAGS,
    SponsorRegexFlag,
    compileSponsorPattern,
    formatSponsorRuleDate,
    resolveSponsorRuleDisplayName,
    sanitizeSponsorRegexFlags,
    todaySponsorRuleDate,
} from "../../utils/sponsorRegex";
import {
    getBuiltinSponsorRegexRule,
    getDefaultSponsorRegexRules,
    getEffectiveSponsorRegexRules,
    getLatestDefaultUpdateDate,
    getUserSponsorRegexRules,
    setUserSponsorRegexRules,
} from "../../config/sponsorRegexOTA";

export interface DynamicSponsorRegexManagerProps {}

export type SponsorRegexCheckState = "idle" | "checking" | "updated" | "up-to-date" | "failed";

export interface DynamicSponsorRegexManagerState {
    rules: DynamicSponsorRegexRule[];
    flags: string;
    invalidRuleIds: string[];
    checkState: SponsorRegexCheckState;
}

function isBuiltinRule(ruleId: string): boolean {
    return getBuiltinSponsorRegexRule(ruleId) !== undefined;
}

function getRuleName(rule: DynamicSponsorRegexRule): string {
    return resolveSponsorRuleDisplayName(rule, chrome.i18n.getUILanguage()) || rule.id;
}

/**
 * 内置规则只同步 id、pattern、enabled 和当前显示名称，其他元数据从默认规则继承。
 * 保存名称可在默认规则被移除后继续显示；已保存的名称也会覆盖后续 OTA 改名。
 */
function toSyncedUserRule(
    rule: DynamicSponsorRegexRule,
    builtin: DynamicSponsorRegexRule | undefined,
): DynamicSponsorRegexRule {
    if (!builtin) return rule;

    const name = resolveSponsorRuleDisplayName(rule, chrome.i18n.getUILanguage(), builtin.locales);
    const synced: DynamicSponsorRegexRule = { id: rule.id, pattern: rule.pattern, enabled: rule.enabled };
    if (name !== undefined) synced.name = name;

    return synced;
}

function getInvalidRuleIds(rules: DynamicSponsorRegexRule[], flags: string): string[] {
    return rules
        .filter((rule) => rule.pattern.trim() !== "" && compileSponsorPattern(rule.pattern, flags) === null)
        .map((rule) => rule.id);
}

function loadRules(flags: string): Pick<DynamicSponsorRegexManagerState, "rules" | "invalidRuleIds"> {
    const rules = getEffectiveSponsorRegexRules();

    return { rules, invalidRuleIds: getInvalidRuleIds(rules, flags) };
}

class DynamicSponsorRegexManagerComponent extends React.Component<
    DynamicSponsorRegexManagerProps,
    DynamicSponsorRegexManagerState
> {
    constructor(props: DynamicSponsorRegexManagerProps) {
        super(props);

        const flags = sanitizeSponsorRegexFlags(Config.config.dynamicAndCommentSponsorRegexFlags);

        this.state = { flags, ...loadRules(flags), checkState: "idle" };
    }

    /** 存储事件刷新规则时保留本次手动检查的状态。 */
    update(): void {
        const flags = sanitizeSponsorRegexFlags(Config.config.dynamicAndCommentSponsorRegexFlags);

        this.setState({ flags, ...loadRules(flags) });
    }

    render(): React.ReactElement {
        const rules = this.state.rules;
        const enabledCount = rules.filter((rule) => rule.enabled && rule.pattern.trim()).length;

        return (
            <OptionsThemeProvider>
                <div className="bsb-setting-item">
                    <div className="bsb-manager-header" style={{ justifyContent: "space-between", marginBottom: 10 }}>
                        <Space size={8} wrap>
                            <Typography.Text strong>
                                {chrome.i18n
                                    .getMessage("dynamicAndCommentSponsorRegexPattern")
                                    .replace(/[:：\s]+$/, "")}
                            </Typography.Text>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                {chrome.i18n.getMessage("dynamicSponsorRegexRuleEnabledCount", [String(enabledCount)])}
                            </Typography.Text>
                        </Space>
                        <Space size={8} wrap>
                            <Button
                                id="checkSponsorRegexUpdate"
                                size="small"
                                loading={this.state.checkState === "checking"}
                                onClick={this.checkRemoteConfig.bind(this)}
                            >
                                {chrome.i18n.getMessage(
                                    this.state.checkState === "checking"
                                        ? "dynamicSponsorRegexConfigChecking"
                                        : "dynamicSponsorRegexConfigCheck",
                                )}
                            </Button>
                            <span id="sponsorRegexConfigStatus" className="sponsor-regex-rule-status">
                                {this.renderConfigStatus()}
                            </span>
                        </Space>
                    </div>
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
                        {chrome.i18n.getMessage("dynamicAndCommentSponsorRegexPatternDescription")}
                    </Typography.Paragraph>

                    <div className="bsb-regex-flags-bar">
                        <span className="optionLabel">
                            {chrome.i18n.getMessage("dynamicAndCommentSponsorRegexFlags")}
                        </span>
                        <span className="bsb-regex-flags-list">
                            {SPONSOR_REGEX_FLAGS.map((flag) => (
                                <span key={flag} className="bsb-regex-flag-chip">
                                    <input
                                        id={`sponsorRegexFlag_${flag}`}
                                        type="checkbox"
                                        checked={this.state.flags.includes(flag)}
                                        onChange={(event) => this.toggleFlag(flag, event.target.checked)}
                                    />
                                    <label htmlFor={`sponsorRegexFlag_${flag}`}>
                                        {chrome.i18n.getMessage(`dynamicSponsorRegexFlag_${flag}`)}
                                    </label>
                                </span>
                            ))}
                        </span>
                    </div>
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
                        {chrome.i18n.getMessage("dynamicAndCommentSponsorRegexFlagsDescription")}
                    </Typography.Paragraph>

                    {rules.length === 0 ? (
                        <div className="bsb-empty-hint">{chrome.i18n.getMessage("dynamicSponsorRegexRuleEmpty")}</div>
                    ) : (
                        <div className="bsb-table-scroll">
                            <table className="categoryChooserTable bsb-clean-table">
                                <thead>
                                    <tr className="categoryTableElement categoryTableHeader">
                                        <th style={{ width: 58 }}>
                                            {chrome.i18n.getMessage("dynamicSponsorRegexRuleEnabled")}
                                        </th>
                                        <th style={{ width: 150 }}>
                                            {chrome.i18n.getMessage("dynamicSponsorRegexRuleName")}
                                        </th>
                                        <th>{chrome.i18n.getMessage("dynamicSponsorRegexRulePattern")}</th>
                                        <th style={{ width: 108 }}>
                                            {chrome.i18n.getMessage("dynamicSponsorRegexRuleUpdateDate")}
                                        </th>
                                        <th style={{ width: 84 }}>
                                            {chrome.i18n.getMessage("dynamicSponsorRegexRuleActions")}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rules.map((rule) => (
                                        <tr key={rule.id} className="categoryTableElement" data-rule-id={rule.id}>
                                            <td>
                                                <input
                                                    type="checkbox"
                                                    checked={rule.enabled}
                                                    onChange={(event) =>
                                                        this.updateRule(rule.id, { enabled: event.target.checked })
                                                    }
                                                />
                                            </td>
                                            <td>{this.renderName(rule)}</td>
                                            <td>
                                                <input
                                                    className="option-text-box"
                                                    data-rule-pattern
                                                    style={{
                                                        width: "100%",
                                                        minWidth: "180px",
                                                        ...(this.state.invalidRuleIds.includes(rule.id)
                                                            ? { borderColor: "#e06c75" }
                                                            : {}),
                                                    }}
                                                    type="text"
                                                    value={rule.pattern}
                                                    spellCheck={false}
                                                    placeholder={chrome.i18n.getMessage(
                                                        "dynamicSponsorRegexRulePatternPlaceholder",
                                                    )}
                                                    onChange={(event) =>
                                                        this.updateRule(rule.id, { pattern: event.target.value })
                                                    }
                                                />
                                                {this.state.invalidRuleIds.includes(rule.id) && (
                                                    <div className="small-description" style={{ color: "#e06c75" }}>
                                                        {chrome.i18n.getMessage(
                                                            "dynamicSponsorRegexRulePatternInvalid",
                                                        )}
                                                    </div>
                                                )}
                                            </td>
                                            <td style={{ whiteSpace: "nowrap" }}>
                                                {formatSponsorRuleDate(rule.updateAt) ?? "—"}
                                            </td>
                                            <td style={{ whiteSpace: "nowrap" }}>
                                                {isBuiltinRule(rule.id) ? (
                                                    <Button
                                                        size="small"
                                                        className="option-button"
                                                        onClick={() => this.resetRule(rule.id)}
                                                    >
                                                        {chrome.i18n.getMessage("dynamicSponsorRegexRuleReset")}
                                                    </Button>
                                                ) : (
                                                    <Button
                                                        size="small"
                                                        danger
                                                        className="option-button"
                                                        onClick={() => this.removeRule(rule.id)}
                                                    >
                                                        {chrome.i18n.getMessage("dynamicSponsorRegexRuleDelete")}
                                                    </Button>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}

                    <div className="sponsor-regex-rule-actions">
                        <Button
                            id="addSponsorRegexRule"
                            size="small"
                            type="primary"
                            className="option-button"
                            onClick={this.addCustomRule.bind(this)}
                        >
                            {chrome.i18n.getMessage("dynamicSponsorRegexRuleAdd")}
                        </Button>
                        <Button
                            id="resetSponsorRegexRules"
                            size="small"
                            className="option-button"
                            onClick={this.resetAllRules.bind(this)}
                        >
                            {chrome.i18n.getMessage("dynamicSponsorRegexRuleResetAll")}
                        </Button>
                    </div>
                </div>
            </OptionsThemeProvider>
        );
    }

    private renderConfigStatus(): string {
        const latestDate = getLatestDefaultUpdateDate() ?? "";

        switch (this.state.checkState) {
            case "updated":
                return chrome.i18n.getMessage("dynamicSponsorRegexConfigUpdated", [
                    String(getDefaultSponsorRegexRules().length),
                ]);
            case "up-to-date":
                return chrome.i18n.getMessage("dynamicSponsorRegexConfigUpToDate");
            case "failed":
                return chrome.i18n.getMessage("dynamicSponsorRegexConfigFailed");
            case "checking":
                return chrome.i18n.getMessage("dynamicSponsorRegexConfigChecking");
            case "idle":
            default: {
                const remote = Config.local?.sponsorRegexRemoteConfig;
                return remote
                    ? chrome.i18n.getMessage("dynamicSponsorRegexConfigSourceRemote", [latestDate])
                    : chrome.i18n.getMessage("dynamicSponsorRegexConfigSourceBuiltin", [latestDate]);
            }
        }
    }

    private renderName(rule: DynamicSponsorRegexRule): React.ReactNode {
        if (isBuiltinRule(rule.id)) return getRuleName(rule);

        return (
            <input
                className="option-text-box"
                data-rule-name
                style={{ width: "100%", minWidth: "100px" }}
                type="text"
                value={rule.name ?? ""}
                placeholder={chrome.i18n.getMessage("dynamicSponsorRegexRuleNamePlaceholder")}
                onChange={(event) => this.updateRule(rule.id, { name: event.target.value })}
            />
        );
    }

    private async checkRemoteConfig(): Promise<void> {
        if (this.state.checkState === "checking") return;

        this.setState({ checkState: "checking" });
        const result = await new Promise<{ status: "updated" | "up-to-date" | "failed" }>((resolve) => {
            chrome.runtime.sendMessage({ message: "checkSponsorRegexConfigUpdate" }, (response) => {
                resolve(chrome.runtime.lastError ? { status: "failed" } : (response ?? { status: "failed" }));
            });
        });
        // 先读取当前页面的配置；后台写入尚未同步到本页时，由存储事件补充刷新。
        this.update();
        this.setState({ checkState: result.status });
    }

    private toggleFlag(flag: SponsorRegexFlag, enabled: boolean): void {
        const selected = new Set(this.state.flags.split(""));
        if (enabled) {
            selected.add(flag);
        } else {
            selected.delete(flag);
        }

        // 按控件顺序序列化，保证相同选项生成相同的 flags。
        const flags = SPONSOR_REGEX_FLAGS.filter((candidate) => selected.has(candidate)).join("");

        this.setState({ flags, invalidRuleIds: getInvalidRuleIds(this.state.rules, flags) });
        Config.config.dynamicAndCommentSponsorRegexFlags = flags;
    }

    private updateRule(ruleId: string, changes: Partial<DynamicSponsorRegexRule>): void {
        const userRules = [...getUserSponsorRegexRules()];
        const index = userRules.findIndex((rule) => rule.id === ruleId);
        const builtin = getBuiltinSponsorRegexRule(ruleId);
        const base = index >= 0 ? userRules[index] : (builtin ?? { id: ruleId, pattern: "", enabled: true });
        const updated: DynamicSponsorRegexRule = {
            ...base,
            ...changes,
            // 默认规则的日期由 OTA 提供；自定义规则记录用户修改日期。
            ...(builtin ? {} : { updateAt: todaySponsorRuleDate() }),
        };

        const synced = toSyncedUserRule(updated, builtin);
        if (index >= 0) userRules[index] = synced;
        else userRules.push(synced);

        setUserSponsorRegexRules(userRules);
        this.refreshState();
    }

    private resetRule(ruleId: string): void {
        setUserSponsorRegexRules(getUserSponsorRegexRules().filter((rule) => rule.id !== ruleId));
        this.refreshState();
    }

    private refreshState(): void {
        this.setState(loadRules(this.state.flags));
    }

    private addCustomRule(): void {
        // 随机后缀降低同一毫秒创建多条规则时的 id 冲突概率。
        const id = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        setUserSponsorRegexRules([
            ...getUserSponsorRegexRules(),
            { id, name: "", pattern: "", enabled: true, updateAt: todaySponsorRuleDate() },
        ]);
        this.refreshState();
    }

    private removeRule(ruleId: string): void {
        if (!confirm(chrome.i18n.getMessage("dynamicSponsorRegexRuleConfirmDelete"))) return;

        setUserSponsorRegexRules(getUserSponsorRegexRules().filter((rule) => rule.id !== ruleId));
        this.refreshState();
    }

    private resetAllRules(): void {
        if (!confirm(chrome.i18n.getMessage("dynamicSponsorRegexRuleConfirmReset"))) return;

        setUserSponsorRegexRules([]);
        this.refreshState();
    }
}

export default DynamicSponsorRegexManagerComponent;
