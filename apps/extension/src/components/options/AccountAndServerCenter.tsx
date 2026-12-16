import {
    CheckOutlined,
    CopyOutlined,
    DownloadOutlined,
    EditOutlined,
    ExportOutlined,
    EyeInvisibleOutlined,
    EyeOutlined,
    KeyOutlined,
    PlusOutlined,
    ReloadOutlined,
    SwapOutlined,
    SyncOutlined,
    UploadOutlined,
    WarningOutlined,
} from "@ant-design/icons";
import {
    Alert,
    Button,
    Card,
    Descriptions,
    Divider,
    Input,
    Modal,
    Space,
    Tabs,
    Tag,
    Tooltip,
    Typography,
    message,
} from "antd";
import * as React from "react";
import * as CompileConfig from "../../../config.json";
import Config from "../../config";
import { StorageChangesObject } from "../../config/config";
import { getServerKind, SERVER_KIND_MESSAGE } from "../../config/officialServers";
import { normalizeServerAddress, SERVER_ROUTER_STORAGE_KEY } from "../../config/serverConfig";
import {
    addServer as addConfiguredServer,
    getEffectiveServers,
    getOfficialServers,
    removeServer,
    resetServerList,
    setPrimaryServer,
} from "../../config/serverPreferences";
import {
    accountServer,
    exportCredentials,
    generateNewAccount,
    migrateLegacyAccount,
    restoreCredentials,
    verifyCurrentAccount,
} from "../../requests/accountCredentials";
import type { ServerAddressCheckResult, ServerNodeStatus, ServerRouterStatus } from "../../requests/serverRouter";
import { FetchResponse } from "../../requests/type/requestType";
import { currentPublicUserID, setUsername } from "../../requests/user";
import { requestServerPermissions } from "../../options/serverPermissions";
import OptionsThemeProvider from "./OptionsThemeProvider";

export { requestServerPermissions };

function validateServerUrl(raw: string): string | null {
    const normalized = normalizeServerAddress(raw);
    if (!normalized.startsWith("https://") && !normalized.startsWith("http://")) {
        return null;
    }
    try {
        const parsed = new URL(normalized);
        if (!parsed.hostname) return null;
        return normalized;
    } catch {
        return null;
    }
}

type DisplayHealthState = ServerNodeStatus["healthState"] | "checking" | null;

function healthLabel(state: DisplayHealthState): string {
    if (!state) return chrome.i18n.getMessage("serverNodeUnknown");
    return chrome.i18n.getMessage(
        {
            available: "serverNodeAvailable",
            open: "serverNodeOpen",
            recovering: "serverNodeRecovering",
            checking: "serverNodeChecking",
        }[state],
    );
}

function getMirrorSummaryState(mirrors: ServerNodeStatus[]): ServerNodeStatus["healthState"] | null {
    if (mirrors.length === 0) return null;
    if (mirrors.some((node) => node.healthState === "available")) return "available";
    if (mirrors.some((node) => node.healthState === "recovering")) return "recovering";
    return "open";
}

function AccountAndServerInner(): React.ReactElement {
    const [msgApi, msgHolder] = message.useMessage();
    const [, forceRender] = React.useReducer((n: number) => n + 1, 0);

    // Account state
    const [accountBusy, setAccountBusy] = React.useState(false);
    const [accountError, setAccountError] = React.useState("");
    const [publicUserId, setPublicUserId] = React.useState("");
    const [userName, setUserName] = React.useState("");
    const [editingName, setEditingName] = React.useState(false);
    const [draftName, setDraftName] = React.useState("");
    const [savingName, setSavingName] = React.useState(false);

    // Credential modal state
    const [credModalOpen, setCredModalOpen] = React.useState(false);
    const [credTab, setCredTab] = React.useState("backup");
    const [exportedSeed, setExportedSeed] = React.useState("");
    const [exportedLegacyId, setExportedLegacyId] = React.useState("");
    const [revealSeed, setRevealSeed] = React.useState(false);
    const [importSeedInput, setImportSeedInput] = React.useState("");
    const [importIdInput, setImportIdInput] = React.useState("");
    const [credBusy, setCredBusy] = React.useState(false);
    const [credNotice, setCredNotice] = React.useState<{ type: "success" | "error"; text: string } | null>(null);
    const [generatedSeed, setGeneratedSeed] = React.useState("");
    const fileInputRef = React.useRef<HTMLInputElement>(null);

    // Server router state
    const [routerStatus, setRouterStatus] = React.useState<ServerRouterStatus>({ activeAddress: "", nodes: [] });
    const [primaryDraft, setPrimaryDraft] = React.useState(() => normalizeServerAddress(getEffectiveServers().primary));
    const [draftCheckState, setDraftCheckState] = React.useState<DisplayHealthState>(null);
    const [checkingAddresses, setCheckingAddresses] = React.useState<Record<string, boolean>>({});
    const [probingAll, setProbingAll] = React.useState(false);
    const [mirrorsExpanded, setMirrorsExpanded] = React.useState(false);
    const [newMirrorInput, setNewMirrorInput] = React.useState("");
    const primaryInputFocused = React.useRef(false);

    const refreshRouterStatus = React.useCallback(() => {
        chrome.runtime.sendMessage({ message: "getServerStatus" }, (status: ServerRouterStatus) => {
            if (!chrome.runtime.lastError && status) {
                setRouterStatus(status);
            }
        });
    }, []);

    const refreshProfile = React.useCallback(async () => {
        try {
            const uid = await currentPublicUserID();
            setPublicUserId(uid);
            if (!uid) return;
            const res = await new Promise<FetchResponse | null>((resolve) => {
                chrome.runtime.sendMessage(
                    {
                        message: "sendRequest",
                        type: "GET",
                        endpoint: "/api/userInfo",
                        data: { publicUserID: uid, values: ["userName"] },
                        headers: {},
                        passive: true,
                    },
                    (reply: FetchResponse) => resolve(chrome.runtime.lastError ? null : reply),
                );
            });
            if (res?.status === 200 && res.responseText) {
                const info = JSON.parse(res.responseText);
                setUserName(info.userName || "");
            }
        } catch {
            // Ignore transient network errors when loading username in settings
        }
    }, []);

    const loadExportedCredentials = React.useCallback(async () => {
        try {
            const current = await exportCredentials();
            setExportedSeed(current.privateKey || "");
            setExportedLegacyId(current.userID || "");
        } catch (err) {
            setExportedSeed("");
            setExportedLegacyId("");
            setCredNotice({ type: "error", text: (err as Error).message });
        }
    }, []);

    React.useEffect(() => {
        refreshRouterStatus();
        void refreshProfile();

        const current = Config.local.signingAccount;
        if (current?.migrationMissing || (current && current.server !== accountServer())) {
            void verifyCurrentAccount(Boolean(current?.migrationMissing)).catch((err: Error) => {
                setAccountError(err.message);
            });
        }

        const syncListener = (changes: StorageChangesObject) => {
            if (
                changes.testingServer ||
                changes.serverPreferences ||
                changes.serverAddress ||
                changes.mirrorServerAddresses ||
                changes.userID
            ) {
                const resolvedPrimary = normalizeServerAddress(getEffectiveServers().primary);
                if (!primaryInputFocused.current) {
                    setPrimaryDraft(resolvedPrimary);
                    setDraftCheckState(null);
                }
                refreshRouterStatus();
                void refreshProfile();
                forceRender();
            }
        };
        const localListener = (changes: StorageChangesObject) => {
            if (
                changes.signingAccount ||
                changes.officialServers ||
                changes.legacyAccountSelected ||
                changes[SERVER_ROUTER_STORAGE_KEY]
            ) {
                const resolvedPrimary = normalizeServerAddress(getEffectiveServers().primary);
                if (!primaryInputFocused.current) {
                    setPrimaryDraft(resolvedPrimary);
                }
                refreshRouterStatus();
                if (changes.signingAccount || changes.legacyAccountSelected) {
                    void refreshProfile();
                }
                forceRender();
            }
        };

        const openModalHandler = (event: Event) => {
            const detail = (event as CustomEvent<{ tab?: string }>).detail;
            setCredTab(detail?.tab || "backup");
            setCredNotice(null);
            setRevealSeed(false);
            setCredModalOpen(true);
            void loadExportedCredentials();
        };

        Config.configSyncListeners.push(syncListener);
        Config.configLocalListeners.push(localListener);
        window.addEventListener("bsb-open-credential-modal", openModalHandler);

        return () => {
            const sIdx = Config.configSyncListeners.indexOf(syncListener);
            if (sIdx >= 0) Config.configSyncListeners.splice(sIdx, 1);
            const lIdx = Config.configLocalListeners.indexOf(localListener);
            if (lIdx >= 0) Config.configLocalListeners.splice(lIdx, 1);
            window.removeEventListener("bsb-open-credential-modal", openModalHandler);
        };
    }, [loadExportedCredentials, refreshProfile, refreshRouterStatus]);

    const copyText = async (value: string, label: string) => {
        try {
            await navigator.clipboard.writeText(value);
            msgApi.success(`已复制${label}`);
        } catch {
            msgApi.error("复制失败，请手动选择文本复制");
        }
    };

    // Account operations
    const account = Config.local.signingAccount;
    const configuredPrimary = accountServer();
    const activeConnectedServer = routerStatus.activeAddress || configuredPrimary;
    const testingEnabled = Boolean(Config.config.testingServer);

    const handleVerifyOrMigrate = async (migration = false) => {
        const targetServer = migration ? account?.server || configuredPrimary : configuredPrimary;
        const currentKey = account?.key || "";
        const permissionPromise = requestServerPermissions([targetServer]);
        setAccountBusy(true);
        setAccountError("");
        try {
            if (!(await permissionPromise)) {
                throw Error(chrome.i18n.getMessage("accountPermission"));
            }
            if (migration) {
                await migrateLegacyAccount(targetServer, currentKey);
                msgApi.success("旧账户迁移已完成");
            } else {
                await verifyCurrentAccount(true, routerStatus.activeAddress);
                msgApi.success(chrome.i18n.getMessage("accountVerified"));
            }
            forceRender();
            void refreshProfile();
        } catch (err) {
            setAccountError(`${chrome.i18n.getMessage("accountVerifyFailed")}：${(err as Error).message}`);
        } finally {
            setAccountBusy(false);
        }
    };

    const handleSwitchLegacyMode = (useLegacy: boolean) => {
        if (useLegacy) {
            Config.local.legacyAccountSelected = true;
            Config.local.signingAccount = null;
            forceRender();
            void refreshProfile();
        } else {
            Config.local.legacyAccountSelected = false;
            void handleVerifyOrMigrate(false);
        }
    };

    const handleSaveUsername = async () => {
        const trimmed = draftName.trim();
        if (!trimmed || trimmed === userName) {
            setEditingName(false);
            return;
        }
        setSavingName(true);
        try {
            const res = await setUsername(trimmed);
            if (res.status === 200) {
                setUserName(trimmed);
                setEditingName(false);
                msgApi.success("用户名已更新");
            } else {
                msgApi.error(res.responseText || `更新失败（HTTP ${res.status}）`);
            }
        } catch (err) {
            msgApi.error((err as Error).message || "用户名更新失败");
        } finally {
            setSavingName(false);
        }
    };

    const handleDownloadCredentials = async () => {
        try {
            const credentials = await exportCredentials();
            if (!credentials.privateKey) throw Error(chrome.i18n.getMessage("accountSeedMissing"));
            const url = URL.createObjectURL(
                new Blob([JSON.stringify(credentials, null, 2)], { type: "application/json" }),
            );
            const link = document.createElement("a");
            link.href = url;
            link.download = "BSB-account.json";
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            msgApi.success("账户凭据备份文件已导出");
        } catch (err) {
            setCredNotice({ type: "error", text: (err as Error).message });
        }
    };

    const handleCredentialFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files?.length) return;
        try {
            const data = JSON.parse(await files[0].text());
            if (typeof data.privateKey !== "string" || (data.userID != null && typeof data.userID !== "string")) {
                throw Error(chrome.i18n.getMessage("incorrectlyFormattedOptions"));
            }
            setImportSeedInput(data.privateKey);
            setImportIdInput(data.userID || "");
            setCredNotice({ type: "success", text: "已读取备份文件，请点击「验证并启用」完成导入。" });
        } catch (err) {
            setCredNotice({ type: "error", text: (err as Error).message });
        } finally {
            event.target.value = "";
        }
    };

    const handleRestoreCredentials = async () => {
        const permissionPromise = requestServerPermissions([configuredPrimary]);
        setCredBusy(true);
        setCredNotice(null);
        try {
            if (!(await permissionPromise)) {
                throw Error(chrome.i18n.getMessage("accountPermission"));
            }
            await restoreCredentials(importSeedInput, importIdInput, routerStatus.activeAddress);
            const current = await exportCredentials();
            setExportedSeed(current.privateKey);
            setExportedLegacyId(current.userID);
            setImportSeedInput("");
            setImportIdInput("");
            setCredNotice({ type: "success", text: "账户凭据已验证并启用。" });
            forceRender();
            void refreshProfile();
        } catch (err) {
            setCredNotice({ type: "error", text: (err as Error).message });
        } finally {
            setCredBusy(false);
        }
    };

    const handleCreateNewAccount = async () => {
        setCredBusy(true);
        setCredNotice(null);
        try {
            const created = await generateNewAccount(routerStatus.activeAddress);
            setGeneratedSeed(created.privateKey);
            setExportedSeed(created.privateKey);
            setExportedLegacyId("");
            setCredNotice({
                type: "success",
                text: "已生成并启用新的 Ed25519 密钥账户，请立即导出备份文件妥善保存私钥。",
            });
            forceRender();
            void refreshProfile();
        } catch (err) {
            setCredNotice({ type: "error", text: (err as Error).message });
        } finally {
            setCredBusy(false);
        }
    };

    // Server operations
    const resolvedPrimary = normalizeServerAddress(getEffectiveServers().primary);
    const officialServers = getOfficialServers();
    const primaryKind = getServerKind(resolvedPrimary, officialServers);
    const isPrimaryDraftChanged = normalizeServerAddress(primaryDraft) !== resolvedPrimary;
    const primaryNode = routerStatus.nodes.find((n) => n.address === resolvedPrimary);
    const primaryChecking = Boolean(
        checkingAddresses[resolvedPrimary] || checkingAddresses[normalizeServerAddress(primaryDraft)],
    );

    const primaryDisplayHealth: DisplayHealthState = primaryChecking
        ? "checking"
        : isPrimaryDraftChanged
          ? draftCheckState
          : (primaryNode?.healthState ?? null);
    const primaryIsActive = !isPrimaryDraftChanged && Boolean(primaryNode?.active);

    const mirrorAddressSet = new Set(getEffectiveServers().mirrors.map(normalizeServerAddress));
    const mirrorNodes = routerStatus.nodes.filter(
        (n) => n.address !== resolvedPrimary && mirrorAddressSet.has(n.address),
    );
    const mirrorSummaryState = getMirrorSummaryState(mirrorNodes);

    const isFailedOver = Boolean(
        routerStatus.activeAddress &&
        resolvedPrimary &&
        normalizeServerAddress(routerStatus.activeAddress) !== resolvedPrimary,
    );
    const hasDegradedNodes = routerStatus.nodes.some((n) => n.healthState !== "available");

    const setAddressChecking = (addr: string, value: boolean) => {
        setCheckingAddresses((prev) => ({ ...prev, [addr]: value }));
    };

    const probeNode = (address: string) => {
        const normalized = normalizeServerAddress(address);
        setAddressChecking(normalized, true);
        chrome.runtime.sendMessage(
            { message: "probeServerNode", address: normalized },
            (status: ServerRouterStatus) => {
                setAddressChecking(normalized, false);
                if (!chrome.runtime.lastError && status) {
                    setRouterStatus(status);
                } else {
                    refreshRouterStatus();
                }
            },
        );
    };

    const handleCheckPrimary = async () => {
        const valid = validateServerUrl(primaryDraft);
        if (!valid) {
            msgApi.error(chrome.i18n.getMessage("customAddressError"));
            return;
        }
        if (!(await requestServerPermissions([valid]))) return;
        setPrimaryDraft(valid);

        if (valid === resolvedPrimary) {
            probeNode(valid);
        } else {
            setAddressChecking(valid, true);
            setDraftCheckState("checking");
            chrome.runtime.sendMessage(
                { message: "checkServerAddress", address: valid },
                (res: ServerAddressCheckResult) => {
                    setAddressChecking(valid, false);
                    if (chrome.runtime.lastError || !res || res.address !== valid) {
                        setDraftCheckState(null);
                        return;
                    }
                    setDraftCheckState(res.healthState);
                },
            );
        }
    };

    const handleSavePrimary = async () => {
        const valid = validateServerUrl(primaryDraft);
        if (!valid) {
            msgApi.error(chrome.i18n.getMessage("customAddressError"));
            return;
        }
        if (!(await requestServerPermissions([valid]))) return;
        setPrimaryDraft(valid);
        setDraftCheckState(null);
        setPrimaryServer(valid);
        msgApi.success("首选服务器已保存");
    };

    const handleResetPrimary = () => {
        if (!confirm(chrome.i18n.getMessage("areYouSureReset"))) return;
        setPrimaryServer(null);
        const next = normalizeServerAddress(getEffectiveServers().primary);
        setPrimaryDraft(next);
        setDraftCheckState(null);
    };

    const handleAddMirror = async () => {
        const valid = validateServerUrl(newMirrorInput);
        if (!valid) {
            msgApi.error(chrome.i18n.getMessage("customAddressError"));
            return;
        }
        if (!(await requestServerPermissions([valid]))) return;
        addConfiguredServer(valid);
        setNewMirrorInput("");
        setTimeout(() => probeNode(valid), 100);
    };

    const handleSelectActiveNode = async (address: string) => {
        const normalized = normalizeServerAddress(address);
        if (!(await requestServerPermissions([normalized]))) return;
        setAddressChecking(normalized, true);
        chrome.runtime.sendMessage(
            { message: "selectServerNode", address: normalized },
            (status: ServerRouterStatus) => {
                setAddressChecking(normalized, false);
                if (!chrome.runtime.lastError && status) {
                    setRouterStatus(status);
                    if (status.activeAddress === normalized) {
                        msgApi.success(`已切换活动连接至 ${normalized}`);
                    } else {
                        msgApi.warning(`${normalized} 当前不可用，无法切换`);
                    }
                }
            },
        );
    };

    const handlePromoteToPrimary = async (address: string) => {
        const normalized = normalizeServerAddress(address);
        if (!(await requestServerPermissions([normalized]))) return;
        setPrimaryServer(normalized);
        setPrimaryDraft(normalized);
        setDraftCheckState(null);
        msgApi.success(`已将 ${normalized} 设为首选服务器`);
    };

    const handleProbeAll = () => {
        setProbingAll(true);
        chrome.runtime.sendMessage({ message: "probeAllServers" }, (status: ServerRouterStatus) => {
            setProbingAll(false);
            if (!chrome.runtime.lastError && status) {
                setRouterStatus(status);
                msgApi.success("已完成全部节点连通性检测");
            }
        });
    };

    const handleResetCircuit = () => {
        chrome.runtime.sendMessage({ message: "resetServerCircuit" }, (status: ServerRouterStatus) => {
            if (!chrome.runtime.lastError && status) {
                setRouterStatus(status);
                msgApi.success("已重置节点熔断与探活计时");
            }
        });
    };

    const accountStatusLabel = !account
        ? chrome.i18n.getMessage("accountLegacyActive")
        : account.migrationMissing
          ? "Ed25519 公钥签名（未迁移旧账户记录）"
          : chrome.i18n.getMessage("accountVerified");
    const statusSummaryText = [accountStatusLabel, account?.server || configuredPrimary, account?.key]
        .filter(Boolean)
        .join(" · ");
    const profileHref = (account?.server || configuredPrimary) + (account ? `/pubkey/${account.key}/` : "/federation/");
    const migrationNeeded = Boolean(account && account.migrationMissing && Config.config.userID);

    return (
        <div className="bsb-account-server-center">
            {msgHolder}

            {/* 1. Unified Account & Authentication Card */}
            <Card
                className="bsb-antd-section-card"
                title={
                    <Space size={8}>
                        <span>账户身份与签名认证</span>
                        {!account ? (
                            <Tag>传统私有 ID</Tag>
                        ) : account.migrationMissing ? (
                            <Tag color="warning">待关联旧记录</Tag>
                        ) : null}
                    </Space>
                }
                extra={
                    <Space size={8} wrap>
                        <Button
                            id="verify-account-key"
                            size="small"
                            icon={<ReloadOutlined />}
                            loading={accountBusy}
                            onClick={() => void handleVerifyOrMigrate(false)}
                        >
                            {chrome.i18n.getMessage("accountRecheck")}
                        </Button>
                        <Button
                            size="small"
                            type="primary"
                            ghost
                            icon={<KeyOutlined />}
                            onClick={() => {
                                setCredTab("backup");
                                setCredNotice(null);
                                setRevealSeed(false);
                                setGeneratedSeed("");
                                setCredModalOpen(true);
                                void loadExportedCredentials();
                            }}
                        >
                            凭据备份与管理
                        </Button>
                        <Button
                            id="account-profile"
                            size="small"
                            href={profileHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            icon={<ExportOutlined />}
                        >
                            {chrome.i18n.getMessage("accountProfile")}
                        </Button>
                    </Space>
                }
            >
                <p id="account-key-status" role="status" className="bsb-sr-status">
                    {accountError || statusSummaryText}
                </p>

                {accountError && (
                    <Alert
                        type="error"
                        showIcon
                        closable
                        onClose={() => setAccountError("")}
                        message={accountError}
                        style={{ marginBottom: 14 }}
                    />
                )}

                {migrationNeeded && (
                    <Alert
                        id="account-migration"
                        type="warning"
                        showIcon
                        icon={<WarningOutlined />}
                        style={{ marginBottom: 14 }}
                        message="当前节点尚未收录旧账户绑定记录"
                        description={chrome.i18n.getMessage("accountMigrationMissing")}
                        action={
                            <Button
                                id="migrate-account"
                                size="small"
                                type="primary"
                                loading={accountBusy}
                                onClick={() => void handleVerifyOrMigrate(true)}
                            >
                                {chrome.i18n.getMessage("accountMigrate")}
                            </Button>
                        }
                    />
                )}

                <Descriptions column={1} size="small" bordered className="bsb-account-descriptions">
                    <Descriptions.Item label="公开用户名">
                        {editingName ? (
                            <Space.Compact style={{ maxWidth: 340, width: "100%" }}>
                                <Input
                                    size="small"
                                    value={draftName}
                                    maxLength={64}
                                    placeholder="输入公开显示名称"
                                    onChange={(e) => setDraftName(e.target.value)}
                                    onPressEnter={() => void handleSaveUsername()}
                                />
                                <Button
                                    size="small"
                                    type="primary"
                                    icon={<CheckOutlined />}
                                    loading={savingName}
                                    onClick={() => void handleSaveUsername()}
                                >
                                    保存
                                </Button>
                                <Button size="small" onClick={() => setEditingName(false)}>
                                    取消
                                </Button>
                            </Space.Compact>
                        ) : (
                            <Space size={8} wrap>
                                <Typography.Text strong>{userName || "未设置用户名"}</Typography.Text>
                                <Button
                                    size="small"
                                    type="link"
                                    icon={<EditOutlined />}
                                    style={{ paddingInline: 4 }}
                                    onClick={() => {
                                        setDraftName(userName);
                                        setEditingName(true);
                                    }}
                                >
                                    修改
                                </Button>
                            </Space>
                        )}
                    </Descriptions.Item>

                    {account?.key && (
                        <Descriptions.Item label="Ed25519 公钥">
                            <div className="bsb-mono-copy-row">
                                <Typography.Text code className="bsb-mono-break">
                                    {account.key}
                                </Typography.Text>
                                <Tooltip title="复制公钥">
                                    <Button
                                        size="small"
                                        type="text"
                                        icon={<CopyOutlined />}
                                        onClick={() => void copyText(account.key, "公钥")}
                                    />
                                </Tooltip>
                            </div>
                        </Descriptions.Item>
                    )}

                    {publicUserId && (
                        <Descriptions.Item label="公开用户 ID">
                            <div className="bsb-mono-copy-row">
                                <Typography.Text code className="bsb-mono-break">
                                    {publicUserId}
                                </Typography.Text>
                                <Tooltip title="复制公开用户 ID">
                                    <Button
                                        size="small"
                                        type="text"
                                        icon={<CopyOutlined />}
                                        onClick={() => void copyText(publicUserId, "公开用户 ID")}
                                    />
                                </Tooltip>
                            </div>
                        </Descriptions.Item>
                    )}

                    <Descriptions.Item label="认证作用范围">
                        <Space direction="vertical" size={4} style={{ width: "100%" }}>
                            <Space size={8} wrap>
                                <Typography.Text>
                                    最近验证节点：
                                    <Typography.Text code>{account?.server || configuredPrimary}</Typography.Text>
                                </Typography.Text>
                                {activeConnectedServer &&
                                    activeConnectedServer !== (account?.server || configuredPrimary) && (
                                        <Tag color="processing">当前请求路由：{activeConnectedServer}</Tag>
                                    )}
                            </Space>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                {account
                                    ? "提交片段、投票与修改用户名均使用本地 Ed25519 私钥按目标 HTTPS 节点动态签名，故障转移时自动生效且不传输私钥或旧私有 ID。"
                                    : "当前使用传统私有 ID 模式，写请求仅发往首选服务器，不参与跨镜像故障转移。建议启用 Ed25519 公钥签名。"}
                            </Typography.Text>
                        </Space>
                    </Descriptions.Item>
                </Descriptions>

                {Config.config.userID && (
                    <div className="bsb-account-mode-footer">
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {account
                                ? "如需调用仅兼容旧协议的维护接口，可临时切换至传统私有 ID 模式。"
                                : "已保留本地旧私有 ID，可随时切换回 Ed25519 公钥签名认证。"}
                        </Typography.Text>
                        {account ? (
                            <Button
                                id="use-legacy-account"
                                size="small"
                                type="text"
                                onClick={() => handleSwitchLegacyMode(true)}
                            >
                                {chrome.i18n.getMessage("accountUseLegacy")}
                            </Button>
                        ) : (
                            <Button
                                size="small"
                                type="primary"
                                ghost
                                loading={accountBusy}
                                onClick={() => handleSwitchLegacyMode(false)}
                            >
                                启用公钥签名认证
                            </Button>
                        )}
                    </div>
                )}
            </Card>

            {/* 2. Unified Server Connection & Failover Card */}
            {!testingEnabled ? (
                <Card
                    className="bsb-antd-section-card server-settings"
                    title={
                        <Space size={8}>
                            <span>{chrome.i18n.getMessage("serverNodeStatus")}</span>
                            {isFailedOver && (
                                <Tag color="warning" icon={<SwapOutlined />}>
                                    已故障转移
                                </Tag>
                            )}
                        </Space>
                    }
                    extra={
                        <Space size={8} wrap>
                            {hasDegradedNodes && (
                                <Button size="small" onClick={handleResetCircuit}>
                                    重置熔断状态
                                </Button>
                            )}
                            <Button
                                size="small"
                                icon={<SyncOutlined spin={probingAll} />}
                                loading={probingAll}
                                onClick={handleProbeAll}
                            >
                                检测全部节点
                            </Button>
                        </Space>
                    }
                >
                    {isFailedOver ? (
                        <Alert
                            type="warning"
                            showIcon
                            style={{ marginBottom: 16 }}
                            message={`首选服务器暂不可用，当前已自动切换至备用节点：${routerStatus.activeAddress}`}
                            description={chrome.i18n.getMessage("serverNodeStatusDescription")}
                        />
                    ) : (
                        <Typography.Paragraph type="secondary" style={{ fontSize: 12.5, marginBottom: 14 }}>
                            {chrome.i18n.getMessage("serverNodeStatusDescription")}
                        </Typography.Paragraph>
                    )}

                    {/* Primary Server Row (preserves exact E2E structure & selectors) */}
                    <div
                        className={["server-primary-row", primaryDisplayHealth || "", primaryIsActive ? "active" : ""]
                            .filter(Boolean)
                            .join(" ")}
                        id="primaryServerRow"
                        data-server-kind={primaryKind}
                    >
                        <div className="server-primary-main">
                            <div className="server-node-copy">
                                <div className="server-node-heading">
                                    <span className="server-node-role">
                                        {chrome.i18n.getMessage(SERVER_KIND_MESSAGE[primaryKind])}
                                    </span>
                                    <span id="primaryServerSource" className="server-node-badge">
                                        {chrome.i18n.getMessage(
                                            Config.config.serverPreferences.primary === null
                                                ? "serverSourceOfficial"
                                                : "serverSourceManual",
                                        )}
                                    </span>
                                    {!isPrimaryDraftChanged && primaryNode?.latencyMs != null && (
                                        <span className="server-node-badge">{primaryNode.latencyMs} ms</span>
                                    )}
                                </div>
                            </div>

                            <input
                                className="option-text-box server-address-input"
                                type="text"
                                value={primaryDraft}
                                aria-label={chrome.i18n.getMessage("customServerAddress")}
                                onFocus={() => {
                                    primaryInputFocused.current = true;
                                }}
                                onBlur={() => {
                                    primaryInputFocused.current = false;
                                }}
                                onChange={(e) => {
                                    const next = e.target.value;
                                    setPrimaryDraft(next);
                                    if (normalizeServerAddress(next) !== resolvedPrimary) {
                                        setDraftCheckState(null);
                                    }
                                }}
                            />
                        </div>

                        <span
                            id="primaryServerHealth"
                            className={`server-node-state${primaryDisplayHealth ? " " + primaryDisplayHealth : ""}`}
                        >
                            {healthLabel(primaryDisplayHealth)}
                        </span>

                        <div className="server-node-actions">
                            {!primaryIsActive && !isPrimaryDraftChanged && (
                                <button
                                    className="server-node-action"
                                    type="button"
                                    disabled={primaryChecking}
                                    onClick={() => void handleSelectActiveNode(resolvedPrimary)}
                                >
                                    启用
                                </button>
                            )}
                            <button
                                className="server-node-action"
                                id="refreshPrimaryServerStatus"
                                type="button"
                                disabled={primaryChecking}
                                onClick={() => void handleCheckPrimary()}
                            >
                                {chrome.i18n.getMessage("checkServerStatus")}
                            </button>
                            <button
                                className="option-button text-change-set"
                                type="button"
                                disabled={!isPrimaryDraftChanged}
                                onClick={() => void handleSavePrimary()}
                            >
                                {chrome.i18n.getMessage("save")}
                            </button>
                            <button
                                className="server-node-action text-change-reset"
                                type="button"
                                onClick={handleResetPrimary}
                            >
                                {chrome.i18n.getMessage("reset")}
                            </button>
                        </div>
                    </div>

                    {/* Failover Mirror Nodes */}
                    <div className="server-mirror-settings">
                        <div className={`server-mirror-heading${mirrorSummaryState ? " " + mirrorSummaryState : ""}`}>
                            <div className="server-node-copy">
                                <div className="server-node-heading">
                                    <button
                                        className="server-mirror-title-toggle"
                                        id="serverMirrorToggle"
                                        type="button"
                                        aria-expanded={mirrorsExpanded}
                                        aria-controls="serverMirrorContent"
                                        aria-label={chrome.i18n.getMessage(
                                            mirrorsExpanded ? "collapseMirrorServers" : "expandMirrorServers",
                                        )}
                                        onClick={() => setMirrorsExpanded((v) => !v)}
                                    >
                                        <span className="server-mirror-caret" aria-hidden="true">
                                            {mirrorsExpanded ? "▼" : "▶"}
                                        </span>
                                        <span>{chrome.i18n.getMessage("mirrorServerAddresses")}</span>
                                    </button>
                                    <span id="serverNodeCount" className="server-node-count">
                                        {chrome.i18n.getMessage("serverNodeCount", [String(mirrorNodes.length)])}
                                    </span>
                                </div>
                            </div>

                            <span
                                id="serverMirrorState"
                                hidden={mirrorSummaryState === null}
                                className={`server-node-state${mirrorSummaryState ? " " + mirrorSummaryState : ""}`}
                            >
                                {mirrorSummaryState ? healthLabel(mirrorSummaryState) : ""}
                            </span>

                            <div className="server-mirror-actions">
                                <button
                                    className="server-node-action server-list-reset"
                                    type="button"
                                    onClick={() => {
                                        if (!confirm(chrome.i18n.getMessage("areYouSureReset"))) return;
                                        resetServerList();
                                    }}
                                >
                                    {chrome.i18n.getMessage("reset")}
                                </button>
                            </div>
                        </div>

                        <div id="serverMirrorContent" hidden={!mirrorsExpanded}>
                            <div id="serverNodeList">
                                {mirrorNodes.length === 0 ? (
                                    <div className="server-empty-state">
                                        {chrome.i18n.getMessage("serverNodeEmpty")}
                                    </div>
                                ) : (
                                    mirrorNodes.map((node) => {
                                        const kind = getServerKind(node.address, officialServers);
                                        const isChecking = Boolean(checkingAddresses[node.address]);
                                        const displayState: DisplayHealthState = isChecking
                                            ? "checking"
                                            : node.healthState;
                                        const nextProbeAt =
                                            node.openUntil > Date.now() ? node.openUntil : node.nextRecoveryProbeAt;
                                        const isManual = Config.config.serverPreferences.added.includes(node.address);

                                        return (
                                            <div
                                                key={node.address}
                                                className={[
                                                    "server-node-row",
                                                    displayState || "",
                                                    node.active ? "active" : "",
                                                ]
                                                    .filter(Boolean)
                                                    .join(" ")}
                                                data-server-address={node.address}
                                                data-server-kind={kind}
                                            >
                                                <div className="server-node-copy">
                                                    <span className="server-node-address" title={node.address}>
                                                        {node.address}
                                                    </span>
                                                    <div className="server-node-meta">
                                                        <span
                                                            className={`server-node-badge ${kind === "custom" ? "community" : "official"}`}
                                                        >
                                                            {chrome.i18n.getMessage(SERVER_KIND_MESSAGE[kind])}
                                                        </span>
                                                        <span className="server-node-badge">
                                                            {chrome.i18n.getMessage(
                                                                isManual
                                                                    ? "serverSourceManual"
                                                                    : "serverSourceOfficial",
                                                            )}
                                                        </span>
                                                        {node.latencyMs != null && (
                                                            <span className="server-node-badge">
                                                                {node.latencyMs} ms
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>

                                                <div className="server-node-status">
                                                    <span className={`server-node-state ${displayState}`}>
                                                        {healthLabel(displayState)}
                                                    </span>
                                                    {nextProbeAt > Date.now() && (
                                                        <span className="server-node-retry-time">
                                                            {chrome.i18n.getMessage("serverNodeRetryAt", [
                                                                new Date(nextProbeAt).toLocaleString(),
                                                            ])}
                                                        </span>
                                                    )}
                                                </div>

                                                <div className="server-node-actions">
                                                    {!node.active && (
                                                        <button
                                                            className="server-node-action"
                                                            type="button"
                                                            data-server-action="select"
                                                            disabled={isChecking}
                                                            onClick={() => void handleSelectActiveNode(node.address)}
                                                        >
                                                            启用
                                                        </button>
                                                    )}
                                                    <button
                                                        className="server-node-action"
                                                        type="button"
                                                        data-server-action="promote"
                                                        disabled={isChecking}
                                                        onClick={() => void handlePromoteToPrimary(node.address)}
                                                    >
                                                        设为首选
                                                    </button>
                                                    <button
                                                        className="server-node-action"
                                                        type="button"
                                                        data-server-action="check"
                                                        disabled={isChecking}
                                                        onClick={() => probeNode(node.address)}
                                                    >
                                                        {chrome.i18n.getMessage("checkServerStatus")}
                                                    </button>
                                                    <button
                                                        className="server-node-action"
                                                        type="button"
                                                        data-server-action="remove"
                                                        onClick={() => removeServer(node.address)}
                                                    >
                                                        {chrome.i18n.getMessage("removeServer")}
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>

                            <div className="server-add-row">
                                <input
                                    className="server-address-input server-new-address"
                                    type="text"
                                    value={newMirrorInput}
                                    placeholder={chrome.i18n.getMessage("mirrorServerAddressPlaceholder")}
                                    aria-label={chrome.i18n.getMessage("mirrorServerAddressPlaceholder")}
                                    onChange={(e) => setNewMirrorInput(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") void handleAddMirror();
                                    }}
                                />
                                <button
                                    className="option-button server-add-button"
                                    type="button"
                                    disabled={probingAll || !newMirrorInput.trim()}
                                    onClick={() => void handleAddMirror()}
                                >
                                    {chrome.i18n.getMessage("addAndCheckServer")}
                                </button>
                            </div>
                        </div>
                    </div>
                </Card>
            ) : (
                <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 16 }}
                    message={`当前已启用本机测试服务器（${CompileConfig.testingServerAddress}）`}
                    description="测试服务器模式下不启用正式环境节点列表与自动故障转移。关闭下方测试服务器开关即可恢复。"
                />
            )}

            {/* Credential Backup / Import / New Account Modal */}
            <Modal
                title="账户凭据备份与管理"
                open={credModalOpen}
                onCancel={() => setCredModalOpen(false)}
                footer={null}
                width={560}
                destroyOnClose={false}
            >
                {credNotice && (
                    <Alert
                        type={credNotice.type}
                        showIcon
                        closable
                        onClose={() => setCredNotice(null)}
                        message={credNotice.text}
                        style={{ marginBottom: 14 }}
                    />
                )}

                <Tabs
                    activeKey={credTab}
                    onChange={(k) => {
                        setCredTab(k);
                        setCredNotice(null);
                    }}
                    items={[
                        {
                            key: "backup",
                            label: "导出备份",
                            children: (
                                <Space direction="vertical" size={12} style={{ width: "100%" }}>
                                    <Typography.Text type="secondary">
                                        {chrome.i18n.getMessage("accountBackupHelp")}
                                    </Typography.Text>

                                    <div>
                                        <div className="bsb-field-label">
                                            <span>{chrome.i18n.getMessage("accountSeedLabel")}</span>
                                            <Space size={4}>
                                                <Button
                                                    size="small"
                                                    type="text"
                                                    icon={revealSeed ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                                                    onClick={() => setRevealSeed((v) => !v)}
                                                >
                                                    {revealSeed ? "隐藏" : "显示"}
                                                </Button>
                                                <Button
                                                    size="small"
                                                    type="text"
                                                    icon={<CopyOutlined />}
                                                    disabled={!exportedSeed}
                                                    onClick={() => void copyText(exportedSeed, "私钥")}
                                                >
                                                    复制
                                                </Button>
                                            </Space>
                                        </div>
                                        <Input
                                            readOnly
                                            value={
                                                exportedSeed
                                                    ? revealSeed
                                                        ? exportedSeed
                                                        : "•".repeat(32) + exportedSeed.slice(-8)
                                                    : "无可用私钥"
                                            }
                                            style={{ fontFamily: "monospace" }}
                                        />
                                    </div>

                                    {exportedLegacyId && (
                                        <div>
                                            <div className="bsb-field-label">
                                                <span>旧私有用户 ID</span>
                                                <Button
                                                    size="small"
                                                    type="text"
                                                    icon={<CopyOutlined />}
                                                    onClick={() => void copyText(exportedLegacyId, "旧私有用户 ID")}
                                                >
                                                    复制
                                                </Button>
                                            </div>
                                            <Input
                                                readOnly
                                                value={
                                                    revealSeed
                                                        ? exportedLegacyId
                                                        : "•".repeat(20) + exportedLegacyId.slice(-6)
                                                }
                                                style={{ fontFamily: "monospace" }}
                                            />
                                        </div>
                                    )}

                                    <Button
                                        id="credential-export"
                                        type="primary"
                                        icon={<DownloadOutlined />}
                                        disabled={!exportedSeed}
                                        onClick={() => void handleDownloadCredentials()}
                                    >
                                        下载 JSON 备份文件（BSB-account.json）
                                    </Button>
                                </Space>
                            ),
                        },
                        {
                            key: "restore",
                            label: "导入恢复",
                            children: (
                                <Space direction="vertical" size={12} style={{ width: "100%" }}>
                                    <Typography.Text type="secondary">
                                        支持从备份文件（BSB-account.json）加载，或直接输入 64 位十六进制 Ed25519
                                        私钥（或旧私有用户 ID）。
                                    </Typography.Text>

                                    <div>
                                        <input
                                            ref={fileInputRef}
                                            id="credential-file"
                                            type="file"
                                            accept="application/json,.json"
                                            style={{ display: "none" }}
                                            onChange={(e) => void handleCredentialFileSelect(e)}
                                        />
                                        <Button icon={<UploadOutlined />} onClick={() => fileInputRef.current?.click()}>
                                            {chrome.i18n.getMessage("exportOptionsUpload")}
                                        </Button>
                                    </div>

                                    <div>
                                        <div className="bsb-field-label">
                                            <label htmlFor="credential-seed">
                                                {chrome.i18n.getMessage("accountSeedLabel")}
                                            </label>
                                        </div>
                                        <Input.TextArea
                                            id="credential-seed"
                                            rows={2}
                                            value={importSeedInput}
                                            placeholder="64 位十六进制字符串（若仅通过旧私有 ID 恢复可留空）"
                                            autoComplete="off"
                                            spellCheck={false}
                                            style={{ fontFamily: "monospace" }}
                                            onChange={(e) => setImportSeedInput(e.target.value)}
                                        />
                                    </div>

                                    <div>
                                        <div className="bsb-field-label">
                                            <label htmlFor="credential-id">
                                                {chrome.i18n.getMessage("accountOptionalID")}
                                            </label>
                                        </div>
                                        <Input.TextArea
                                            id="credential-id"
                                            rows={2}
                                            value={importIdInput}
                                            placeholder="选填，仅在需要关联或迁移旧账户历史记录时填写"
                                            autoComplete="off"
                                            spellCheck={false}
                                            style={{ fontFamily: "monospace" }}
                                            onChange={(e) => setImportIdInput(e.target.value)}
                                        />
                                    </div>

                                    <Button
                                        id="credential-save"
                                        type="primary"
                                        loading={credBusy}
                                        disabled={!importSeedInput.trim() && !importIdInput.trim()}
                                        onClick={() => void handleRestoreCredentials()}
                                    >
                                        {chrome.i18n.getMessage("accountVerify")}
                                    </Button>
                                </Space>
                            ),
                        },
                        {
                            key: "create",
                            label: "新建密钥账户",
                            children: (
                                <Space direction="vertical" size={12} style={{ width: "100%" }}>
                                    <Alert
                                        type="info"
                                        showIcon
                                        message="生成全新的独立 Ed25519 公钥账户"
                                        description="新账户与旧私有 ID 无关，可直接在所有支持联邦协议的节点间使用。切换前请确认已备份当前正在使用的账户凭据。"
                                    />
                                    {generatedSeed && (
                                        <Alert
                                            type="success"
                                            showIcon
                                            message="新账户私钥（请妥善备份）"
                                            description={
                                                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                                                    <Typography.Text code className="bsb-mono-break">
                                                        {generatedSeed}
                                                    </Typography.Text>
                                                    <Space size={8}>
                                                        <Button
                                                            size="small"
                                                            icon={<CopyOutlined />}
                                                            onClick={() => void copyText(generatedSeed, "新账户私钥")}
                                                        >
                                                            复制私钥
                                                        </Button>
                                                        <Button
                                                            size="small"
                                                            type="primary"
                                                            icon={<DownloadOutlined />}
                                                            onClick={() => void handleDownloadCredentials()}
                                                        >
                                                            下载备份文件
                                                        </Button>
                                                    </Space>
                                                </Space>
                                            }
                                        />
                                    )}
                                    <Divider style={{ margin: "4px 0" }} />
                                    <Button
                                        type="primary"
                                        danger
                                        icon={<PlusOutlined />}
                                        loading={credBusy}
                                        onClick={() => {
                                            if (
                                                confirm(
                                                    "确定生成并切换至全新的 Ed25519 密钥账户吗？切换前请确保当前账户已导出备份。",
                                                )
                                            ) {
                                                void handleCreateNewAccount();
                                            }
                                        }}
                                    >
                                        生成并启用新账户
                                    </Button>
                                </Space>
                            ),
                        },
                    ]}
                />
            </Modal>
        </div>
    );
}

export function AccountAndServerCenter(): React.ReactElement {
    return (
        <OptionsThemeProvider>
            <AccountAndServerInner />
        </OptionsThemeProvider>
    );
}

export default AccountAndServerCenter;
