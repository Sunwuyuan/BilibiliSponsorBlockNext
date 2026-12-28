import { setupWebDavBackup } from "./options/webdavBackup";
import { setupBrowserBackupOptions } from "./options/browserBackup";
import { ACCOUNT_BACKUP_PREFIX, ACCOUNT_BACKUP_DISABLED } from "./backup/browserKeys";
import { omitCloudBackupSecrets, WEBDAV_SETTINGS_STORAGE_KEY } from "./backup/webdav";
import * as React from "react";
import { createRoot } from "react-dom/client";

import * as CompileConfig from "../config.json";
import Config from "./config";
import AccountAndServerCenter from "./components/options/AccountAndServerCenter";

// Make the config public for debugging purposes
window.SB = Config;

import KeybindComponent from "./components/options/KeybindComponent";
import { StorageChangesObject } from "./config/config";
import { showDonationLink } from "./config/configUtils";
import { CategoryChooser, DynamicSponsorChooser } from "./render/CategoryChooser";
import DynamicSponsorRegexManager from "./render/DynamicSponsorRegexManager";
import { setMessageNotice, showMessage } from "./render/MessageNotice";
import UnsubmittedVideos from "./render/UnsubmittedVideos";
import WhitelistManager from "./render/WhitelistManager";
import { CacheStats } from "./types";
import { waitFor } from "./utils/";
import { localizeHtmlPage } from "./utils/setup";
import { applyFadeOut, clamp01 } from "./utils/soundFade";

import { refreshNoticeAppearance, setupNoticeAppearance } from "./options/noticeAppearance";
import { mountRulesPage } from "./options/rules/RulesPage";

let embed = false;

const categoryChoosers: CategoryChooser[] = [];
const unsubmittedVideos: UnsubmittedVideos[] = [];
const whitelistManagers: WhitelistManager[] = [];
const dependentOptionTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
const dynamicSponsorRegexManagers: DynamicSponsorRegexManager[] = [];

if (document.readyState === "complete") {
    void init();
} else {
    document.addEventListener("DOMContentLoaded", () => void init());
}

function selectTab(tabFor: string): void {
    const optionsContainer = document.getElementById("options");
    if (!embed) location.hash = tabFor;

    document.querySelectorAll(".tab-heading").forEach((element) => {
        element.classList.toggle("selected", element.getAttribute("data-for") === tabFor);
    });
    optionsContainer.querySelectorAll(".option-group").forEach((element) => {
        element.classList.toggle("hidden", element.id !== tabFor);
    });
}

async function init() {
    await waitFor(() => Config.config !== null, 5000, 10);

    localizeHtmlPage();

    // Mount unified Ant Design 5 Account, Auth & Server Failover Center
    const accountServerRoot = document.getElementById("account-server-root");
    if (accountServerRoot) {
        createRoot(accountServerRoot).render(React.createElement(AccountAndServerCenter));
    }

    // Wire shortcut from Backup tab directly to Account Credential Modal
    document.getElementById("open-credential-backup-shortcut")?.addEventListener("click", () => {
        selectTab("advanced");
        setTimeout(() => {
            window.dispatchEvent(new CustomEvent("bsb-open-credential-modal", { detail: { tab: "backup" } }));
        }, 30);
    });

    // Keep testingServer toggle hidden unless previously enabled so users can exit testing mode
    const testingBlock = document.querySelector<HTMLElement>('[data-sync="testingServer"]');
    if (testingBlock) {
        testingBlock.style.display = Config.config.testingServer ? "" : "none";
    }

    // setup message component
    setMessageNotice(Config.config.darkMode);

    // Retired links only select the behavior section, never enable the experiment.
    if (location.hash === "#skip-rules") {
        const url = new URL(location.href);
        url.hash = "behavior";
        window.history.replaceState(null, "", url.toString());
    }
    // The public rollout switch has exactly two states. Shadow remains an internal diagnostic mode.
    if (Config.config.skipEngineMode === "shadow") Config.config.skipEngineMode = "legacy";
    updateBehaviorMode();

    // selected tab
    if (location.hash !== "") {
        const substr = location.hash.slice(1);
        let menuItem = document.querySelector(`[data-for='${substr}']`);
        if (menuItem == null) menuItem = document.querySelector(`[data-for='behavior']`);
        menuItem.classList.add("selected");
    } else {
        document.querySelector(`[data-for='behavior']`).classList.add("selected");
    }

    document.getElementById("version").innerText = "v. " + chrome.runtime.getManifest().version;

    // Remove header if needed
    if (window.location.hash === "#embed") {
        embed = true;
        for (const element of document.getElementsByClassName("titleBar")) {
            element.classList.add("hidden");
        }
        document.getElementById("options").classList.add("embed");
    }

    if (!Config.configSyncListeners.includes(optionsConfigUpdateListener)) {
        Config.configSyncListeners.push(optionsConfigUpdateListener);
    }

    if (!Config.configLocalListeners.includes(optionsLocalConfigUpdateListener)) {
        Config.configLocalListeners.push(optionsLocalConfigUpdateListener);
    }

    if (!Config.config.darkMode) {
        document.documentElement.setAttribute("data-theme", "light");
    } else {
        document.documentElement.setAttribute("data-theme", "dark");
    }

    const donate = document.getElementById("sbDonate");
    if (donate) {
        donate.addEventListener("click", () => (Config.config.donateClicked = Config.config.donateClicked + 1));
        if (!showDonationLink()) {
            donate.classList.add("hidden");
        }
    }

    // Set all of the toggle options to the correct option
    const optionsContainer = document.getElementById("options");
    const optionsElements = optionsContainer.querySelectorAll("*");

    for (let i = 0; i < optionsElements.length; i++) {
        const dependentOnName = optionsElements[i].getAttribute("data-dependent-on");
        const dependentOn = optionsContainer.querySelector(`[data-sync='${dependentOnName}']`);
        let isDependentOnReversed = false;
        if (dependentOn)
            isDependentOnReversed =
                dependentOn.getAttribute("data-toggle-type") === "reverse" ||
                optionsElements[i].getAttribute("data-dependent-on-inverted") === "true";

        if (
            (await shouldHideOption(optionsElements[i])) ||
            (dependentOn && (isDependentOnReversed ? Config.config[dependentOnName] : !Config.config[dependentOnName]))
        ) {
            optionsElements[i].classList.add("hidden", "hiding");
            if (!dependentOn) continue;
        }

        const option = optionsElements[i].getAttribute("data-sync");

        switch (optionsElements[i].getAttribute("data-type")) {
            case "browser-backup":
                setupBrowserBackupOptions(optionsElements[i] as HTMLElement);
                break;
            case "webdav-backup":
                setupWebDavBackup(optionsElements[i] as HTMLElement);
                break;
            case "toggle": {
                const optionResult = Config.config[option];

                const checkbox = optionsElements[i].querySelector("input");
                const reverse = optionsElements[i].getAttribute("data-toggle-type") === "reverse";

                const confirmMessage = optionsElements[i].getAttribute("data-confirm-message");
                const confirmOnTrue = optionsElements[i].getAttribute("data-confirm-on") !== "false";

                if (optionResult != undefined) checkbox.checked = reverse ? !optionResult : optionResult;

                checkbox.addEventListener("click", async () => {
                    if (
                        confirmMessage &&
                        ((confirmOnTrue && checkbox.checked) || (!confirmOnTrue && !checkbox.checked)) &&
                        !confirm(chrome.i18n.getMessage(confirmMessage))
                    ) {
                        checkbox.checked = !checkbox.checked;
                        return;
                    }

                    Config.config[option] = reverse ? !checkbox.checked : checkbox.checked;

                    switch (option) {
                        case "disableAutoSkip":
                            if (!checkbox.checked) {
                                Config.config["dontShowNotice"] = false;
                                const showNoticeSwitch = <HTMLInputElement>(
                                    document.querySelector("[data-sync='dontShowNotice'] input")
                                );
                                if (showNoticeSwitch) showNoticeSwitch.checked = true;
                            }
                            break;
                        case "showDonationLink":
                            if (checkbox.checked) document.getElementById("sbDonate")?.classList.add("hidden");
                            else document.getElementById("sbDonate")?.classList.remove("hidden");
                            break;
                        case "darkMode":
                            document.documentElement.setAttribute("data-theme", checkbox.checked ? "dark" : "light");
                            break;
                        case "trackDownvotes":
                            if (!checkbox.checked) {
                                Config.local.downvotedSegments = {};
                            }
                            break;
                        case "enableCache":
                            if (checkbox.checked) {
                                refreshCacheStats();
                            } else {
                                chrome.runtime.sendMessage({ message: "clearAllCache" });
                            }
                            break;
                    }

                    void updateDependentOptions(optionsContainer, option);
                });
                break;
            }
            case "text-change": {
                const textChangeInput = <HTMLInputElement>optionsElements[i].querySelector(".option-text-box");
                const textChangeSetButton = <HTMLButtonElement>optionsElements[i].querySelector(".text-change-set");
                if (!textChangeInput || !textChangeSetButton) break;

                textChangeInput.value = Config.config[option] ?? "";

                textChangeSetButton.addEventListener("click", () => {
                    Config.config[option] = textChangeInput.value;
                    showMessage(chrome.i18n.getMessage("save"), "success");
                });

                const textChangeResetButton = <HTMLElement>optionsElements[i].querySelector(".text-change-reset");
                textChangeResetButton?.addEventListener("click", () => {
                    if (!confirm(chrome.i18n.getMessage("areYouSureReset"))) return;
                    Config.config[option] = Config.syncDefaults[option];
                    textChangeInput.value = Config.config[option];
                });

                break;
            }
            case "private-text-change": {
                const button = optionsElements[i].querySelector(".trigger-button");
                button?.addEventListener("click", () => activatePrivateTextChange(<HTMLElement>optionsElements[i]));

                if (option === "*") {
                    const downloadButton = optionsElements[i].querySelector(".download-button");
                    downloadButton?.addEventListener("click", () => downloadConfig(optionsElements[i]));

                    const uploadButton = optionsElements[i].querySelector(".upload-button");
                    uploadButton?.addEventListener("change", (e) => uploadConfig(e, optionsElements[i] as HTMLElement));
                }

                break;
            }
            case "button-press": {
                const actionButton = optionsElements[i].querySelector(".trigger-button");
                const confirmMessage = optionsElements[i].getAttribute("data-confirm-message");

                actionButton?.addEventListener("click", () => {
                    if (confirmMessage !== null && !confirm(chrome.i18n.getMessage(confirmMessage))) {
                        return;
                    }
                    switch (optionsElements[i].getAttribute("data-sync")) {
                        case "copyDebugInformation":
                            copyDebugOutputToClipboard();
                            break;
                        case "resetToDefault":
                            Config.resetToDefault();
                            setTimeout(() => window.location.reload(), 200);
                            break;
                    }
                });

                break;
            }
            case "keybind-change": {
                const root = createRoot(optionsElements[i].querySelector("div"));
                root.render(React.createElement(KeybindComponent, { option: option }));
                break;
            }
            case "custom-skip-sound": {
                setupCustomSkipSound(optionsElements[i] as HTMLElement);
                break;
            }
            case "skip-sound-volume": {
                setupSkipSoundVolume(optionsElements[i] as HTMLElement);
                break;
            }
            case "skip-sound-fade": {
                setupSkipSoundFade(optionsElements[i] as HTMLElement);
                break;
            }
            case "display": {
                updateDisplayElement(<HTMLElement>optionsElements[i]);
                break;
            }
            case "number-change": {
                const configValue = Config.config[option];
                const numberInput = optionsElements[i].querySelector("input");

                if (isNaN(configValue) || configValue < 0) {
                    numberInput.value = Config.syncDefaults[option];
                } else {
                    numberInput.value = configValue;
                }

                numberInput.addEventListener("input", () => {
                    Config.config[option] = numberInput.value;
                });

                break;
            }
            case "selector": {
                const configValue = Config.config[option];
                const selectorElement = optionsElements[i].querySelector(".selector-element") as HTMLSelectElement;
                selectorElement.value = configValue;

                selectorElement.addEventListener("change", () => {
                    let value: string | number = selectorElement.value;
                    if (!isNaN(Number(value))) value = Number(value);

                    const selectedOption = selectorElement.selectedOptions[0];
                    const confirmMessage = selectedOption.getAttribute("data-confirm-message");

                    if (confirmMessage && !confirm(chrome.i18n.getMessage(confirmMessage))) {
                        selectorElement.value = Config.config[option];
                        return;
                    }

                    Config.config[option] = value;
                });
                break;
            }
            case "notice-appearance":
                setupNoticeAppearance(optionsElements[i]);
                break;
            case "react-CategoryChooserComponent":
                categoryChoosers.push(new CategoryChooser(optionsElements[i]));
                break;
            case "react-UnsubmittedVideosComponent":
                unsubmittedVideos.push(new UnsubmittedVideos(optionsElements[i]));
                break;
            case "react-DynamicSponsorChooserComponent":
                categoryChoosers.push(new DynamicSponsorChooser(optionsElements[i]));
                break;
            case "react-WhitelistManagerComponent":
                whitelistManagers.push(new WhitelistManager(optionsElements[i]));
                break;
            case "react-DynamicSponsorRegexManagerComponent":
                dynamicSponsorRegexManagers.push(new DynamicSponsorRegexManager(optionsElements[i]));
                break;
            case "cache-stats": {
                setupCacheManagement(optionsElements[i] as HTMLElement);
                break;
            }
        }
    }

    mountRulesPage(document.getElementById("skip-rules-root"), document.getElementById("category-type"));

    // Tab interaction
    const tabElements = document.getElementsByClassName("tab-heading");
    for (let i = 0; i < tabElements.length; i++) {
        const tabFor = tabElements[i].getAttribute("data-for");
        if (tabElements[i].classList.contains("selected")) {
            document.getElementById(tabFor)?.classList.remove("hidden");
        }
        tabElements[i].addEventListener("click", () => {
            if (tabFor) selectTab(tabFor);
        });
    }

    const legacyEngineToggle = document.querySelector<HTMLInputElement>("#legacy-engine-enabled");
    legacyEngineToggle.addEventListener("change", () => {
        Config.config.skipRulesRollout = "existing";
        Config.config.skipEngineMode = legacyEngineToggle.checked ? "legacy" : "rules";
        updateBehaviorMode();
    });
}

/** The saved engine choice is also the only source of truth for the behavior page. */
function updateBehaviorMode(): void {
    const enabled = Config.config.skipEngineMode === "rules";
    document.querySelector<HTMLInputElement>("#legacy-engine-enabled").checked = !enabled;
    document.getElementById("classic-behavior").classList.toggle("hidden", enabled);
    document.getElementById("legacy-notice-settings").classList.toggle("hidden", enabled);
    document.getElementById("skip-rules").classList.toggle("hidden", !enabled);
    document.getElementById("behavior").classList.toggle("rules-enabled", enabled);
}

async function shouldHideOption(element: Element): Promise<boolean> {
    return (
        (element.getAttribute("data-private-only") === "true" && !(await isIncognitoAllowed())) ||
        (element.getAttribute("data-no-safari") === "true" && navigator.vendor === "Apple Computer, Inc.")
    );
}

/** Local clicks and storage updates share one cancellable visibility transition. */
async function updateDependentOptions(container: Element, key: string): Promise<void> {
    for (const dependent of container.querySelectorAll(`[data-dependent-on='${key}']`)) {
        const forceHide = await shouldHideOption(dependent);
        const source = container.querySelector(`[data-sync='${key}']`);
        const reverse =
            source?.getAttribute("data-toggle-type") === "reverse" ||
            dependent.getAttribute("data-dependent-on-inverted") === "true";
        const hidden = forceHide || (reverse ? !!Config.config[key] : !Config.config[key]);
        clearTimeout(dependentOptionTimers.get(dependent));
        if (hidden) dependent.classList.add("hiding");
        else dependent.classList.remove("hidden");
        dependentOptionTimers.set(
            dependent,
            setTimeout(
                () => {
                    if (hidden) dependent.classList.add("hidden");
                    else dependent.classList.remove("hiding");
                    dependentOptionTimers.delete(dependent);
                },
                hidden ? 400 : 1,
            ),
        );
    }
}

function optionsConfigUpdateListener(changes: StorageChangesObject) {
    const optionsContainer = document.getElementById("options");
    const optionsElements = optionsContainer.querySelectorAll("*");

    for (let i = 0; i < optionsElements.length; i++) {
        const key = optionsElements[i].getAttribute("data-sync");
        if (key && key in changes) {
            const element = optionsElements[i];
            const type = element.getAttribute("data-type");
            if (type === "toggle") {
                const input = element.querySelector("input") as HTMLInputElement;
                if (input)
                    input.checked =
                        element.getAttribute("data-toggle-type") === "reverse"
                            ? !Config.config[key]
                            : !!Config.config[key];
            } else if (type === "selector") {
                const select = element.querySelector("select") as HTMLSelectElement;
                if (select) select.value = String(Config.config[key]);
            } else if (type === "notice-appearance") {
                refreshNoticeAppearance(element);
            } else if (type === "number-change") {
                const input = element.querySelector("input") as HTMLInputElement;
                if (input && document.activeElement !== input) input.value = String(Config.config[key]);
            }
        }
        switch (optionsElements[i].getAttribute("data-type")) {
            case "display":
                updateDisplayElement(<HTMLElement>optionsElements[i]);
                break;
        }
    }

    if ("darkMode" in changes) {
        document.documentElement.setAttribute("data-theme", Config.config.darkMode ? "dark" : "light");
    }

    if ("testingServer" in changes) {
        const testingBlock = document.querySelector<HTMLElement>('[data-sync="testingServer"]');
        if (testingBlock) {
            testingBlock.style.display = Config.config.testingServer ? "" : "none";
        }
    }

    for (const key of Object.keys(changes)) void updateDependentOptions(optionsContainer, key);

    if (changes.skipEngineMode) {
        updateBehaviorMode();
    }

    if (changes.categorySelections) {
        for (const chooser of categoryChoosers) {
            chooser.update();
        }
    }

    if (changes.whitelistedChannels) {
        for (const manager of whitelistManagers) {
            manager.update();
        }
    }

    if (changes.dynamicAndCommentSponsorRegexUserRules || changes.dynamicAndCommentSponsorRegexFlags) {
        for (const manager of dynamicSponsorRegexManagers) {
            manager.update();
        }
    }
}

function optionsLocalConfigUpdateListener(changes: StorageChangesObject) {
    if (changes.unsubmittedSegments) {
        for (const chooser of unsubmittedVideos) {
            chooser.update();
        }
    }

    if (changes.sponsorRegexRemoteConfig) {
        for (const manager of dynamicSponsorRegexManagers) {
            manager.update();
        }
    }
}

function updateDisplayElement(element: HTMLElement) {
    const displayOption = element.getAttribute("data-sync");
    const displayText = Config.config[displayOption];
    element.innerText = displayText;
}

function activatePrivateTextChange(element: HTMLElement) {
    const button = element.querySelector(".trigger-button");
    if (button.classList.contains("disabled")) return;

    button.classList.add("disabled");

    const textBox = <HTMLInputElement>element.querySelector(".option-text-box");
    const option = element.getAttribute("data-sync");
    const optionType = element.getAttribute("data-sync-type");

    if (option === "invidiousInstances") {
        element.querySelector(".option-hidden-section").classList.remove("hidden");
        return;
    }

    let result = Config.config[option];
    if (option === "*") {
        result =
            optionType === "local"
                ? JSON.stringify(omitCloudBackupSecrets({ ...Config.cachedLocalStorage }), null, 2)
                : JSON.stringify(Config.cachedSyncConfig, null, 2);
    }

    textBox.value = result;

    const setButton = element.querySelector(".text-change-set");
    setButton.addEventListener("click", async () => {
        await setTextOption(option, element, textBox.value);
    });

    element.querySelector(".option-hidden-section").classList.remove("hidden");
}

async function setTextOption(option: string, element: HTMLElement, value: string, callbackOnError?: () => void) {
    const confirmMessage = element.getAttribute("data-confirm-message");
    const optionType = element.getAttribute("data-sync-type");

    if (confirmMessage === null || confirm(chrome.i18n.getMessage(confirmMessage))) {
        switch (option) {
            case "*":
                try {
                    const newConfig = JSON.parse(value);
                    for (const key in newConfig) {
                        if (
                            key === WEBDAV_SETTINGS_STORAGE_KEY ||
                            key === ACCOUNT_BACKUP_DISABLED ||
                            key.startsWith(ACCOUNT_BACKUP_PREFIX)
                        ) continue;
                        if (optionType === "local") {
                            Config.local[key] = newConfig[key];
                        } else {
                            Config.config[key] = newConfig[key];
                        }
                    }

                    setTimeout(() => window.location.reload(), 200);
                } catch {
                    showMessage(chrome.i18n.getMessage("incorrectlyFormattedOptions"), "error");
                }

                break;
            default:
                Config.config[option] = value;
        }
    } else if (typeof callbackOnError === "function") {
        callbackOnError();
    }
}

function downloadConfig(element: Element) {
    const optionType = element.getAttribute("data-sync-type");

    const file = document.createElement("a");
    const jsonData = JSON.parse(
        JSON.stringify(
            optionType === "local" ? omitCloudBackupSecrets({ ...Config.cachedLocalStorage }) : Config.cachedSyncConfig,
        ),
    );
    const dateTimeString = new Date().toJSON().replace("T", "_").replace(/:/g, ".").replace(/.\d+Z/g, "");
    file.setAttribute("href", `data:text/json;charset=utf-8,${encodeURIComponent(JSON.stringify(jsonData, null, 2))}`);
    file.setAttribute(
        "download",
        `BilibiliSponsorBlock${optionType === "local" ? "OtherData" : "Config"}_${dateTimeString}.json`,
    );
    document.body.append(file);
    file.click();
    file.remove();
}

function uploadConfig(e: Event, element: HTMLElement) {
    const target = e.target as HTMLInputElement;
    if (target.files.length === 1) {
        const file = target.files[0];
        const reader = new FileReader();
        reader.onload = function (ev) {
            void setTextOption("*", element, ev.target.result as string, () => {
                target.value = null;
            });
        };
        reader.readAsText(file);
    }
}

function copyDebugOutputToClipboard() {
    const output = {
        debug: {
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            language: navigator.language,
            extensionVersion: chrome.runtime.getManifest().version,
        },
        config: JSON.parse(JSON.stringify(Config.cachedSyncConfig)),
    };

    delete output.config.userID;
    output.config.serverAddress =
        output.config.serverAddress === CompileConfig.serverAddress
            ? "Default server address"
            : "Custom server address";
    output.config.mirrorServerAddresses = output.config.mirrorServerAddresses.length;
    output.config.serverPreferences = {
        ...output.config.serverPreferences,
        primary: output.config.serverPreferences.primary === null ? "Official feed" : "Manual address",
        added: output.config.serverPreferences.added.length,
    };
    output.config.invidiousInstances = output.config.invidiousInstances.length;
    output.config.whitelistedChannels = output.config.whitelistedChannels.length;

    navigator.clipboard
        .writeText(JSON.stringify(output, null, 4))
        .then(() => {
            showMessage(chrome.i18n.getMessage("copyDebugInformationComplete"), "success");
        })
        .catch(() => {
            showMessage(chrome.i18n.getMessage("copyDebugInformationFailed"), "error");
        });
}

function isIncognitoAllowed(): Promise<boolean> {
    return new Promise((resolve) => chrome.extension.isAllowedIncognitoAccess(resolve));
}

const MAX_CUSTOM_SKIP_SOUND_SIZE = 2 * 1024 * 1024;
const MAX_CUSTOM_SKIP_SOUND_DURATION = 10;

class SoundTooLongError extends Error {}

function getSkipSoundVolume(): number {
    return clamp01(Config.config.skipSoundVolume, 0.1);
}

function getSkipSoundFadeStart(): number {
    return clamp01(Config.config.skipSoundFadeStart, 1);
}

function setupSkipSoundVolume(element: HTMLElement) {
    const slider = element.querySelector<HTMLInputElement>(".volume-slider");
    const valueDisplay = element.querySelector<HTMLElement>(".volume-value");

    const updateDisplay = () => {
        valueDisplay.innerText = `${Math.round(getSkipSoundVolume() * 100)}%`;
    };

    slider.value = String(Math.round(getSkipSoundVolume() * 100));
    updateDisplay();

    slider.addEventListener("input", () => {
        Config.config.skipSoundVolume = Number(slider.value) / 100;
        updateDisplay();
    });
    Config.configSyncListeners.push((changes) => {
        if (!changes.skipSoundVolume) return;
        slider.value = String(Math.round(getSkipSoundVolume() * 100));
        updateDisplay();
    });
}

function setupSkipSoundFade(element: HTMLElement) {
    const slider = element.querySelector<HTMLInputElement>(".fade-slider");
    const valueDisplay = element.querySelector<HTMLElement>(".fade-value");

    const updateDisplay = () => {
        valueDisplay.innerText = `${Math.round(getSkipSoundFadeStart() * 100)}%`;
    };

    slider.value = String(Math.round(getSkipSoundFadeStart() * 100));
    updateDisplay();

    slider.addEventListener("input", () => {
        Config.config.skipSoundFadeStart = Number(slider.value) / 100;
        updateDisplay();
    });
    Config.configSyncListeners.push((changes) => {
        if (!changes.skipSoundFadeStart) return;
        slider.value = String(Math.round(getSkipSoundFadeStart() * 100));
        updateDisplay();
    });
}

function setupCustomSkipSound(element: HTMLElement) {
    const fileInput = element.querySelector<HTMLInputElement>(".custom-sound-file-input");
    const chooseButton = element.querySelector<HTMLElement>(".custom-sound-choose");
    const playButton = element.querySelector<HTMLElement>(".custom-sound-play");
    const resetButton = element.querySelector<HTMLElement>(".custom-sound-reset");
    const status = element.querySelector<HTMLElement>(".custom-sound-status");

    const updateStatus = () => {
        const customSound = Config.local?.customSkipSound;
        status.innerText = customSound?.dataUrl
            ? chrome.i18n.getMessage("customSkipSoundEnabled", [customSound.name])
            : chrome.i18n.getMessage("customSkipSoundDefault");
        status.title = customSound?.dataUrl ? customSound.name : "";
    };

    let previewAudio: HTMLAudioElement | null = null;
    let stopPreviewFade: (() => void) | null = null;
    const stopPreview = () => {
        if (!previewAudio) return;
        stopPreviewFade?.();
        stopPreviewFade = null;
        previewAudio.pause();
        previewAudio.removeAttribute("src");
        previewAudio = null;
        playButton.innerText = chrome.i18n.getMessage("customSkipSoundPlay");
    };

    const preview = () => {
        if (previewAudio) {
            stopPreview();
            return;
        }

        const audio = new Audio(Config.local?.customSkipSound?.dataUrl || chrome.runtime.getURL("icons/beep.ogg"));
        const baseVolume = getSkipSoundVolume();
        audio.volume = baseVolume;
        stopPreviewFade = applyFadeOut(audio, baseVolume, getSkipSoundFadeStart());
        audio.addEventListener("ended", () => {
            if (previewAudio === audio) stopPreview();
        });
        previewAudio = audio;
        void audio.play();
        playButton.innerText = chrome.i18n.getMessage("customSkipSoundStop");
    };

    const validateAudioDataUrl = (dataUrl: string) =>
        new Promise<number>((resolve, reject) => {
            const test = new Audio();
            test.preload = "auto";
            const cleanup = () => {
                clearTimeout(timeout);
                test.removeEventListener("loadedmetadata", onMetadata);
                test.removeEventListener("canplaythrough", onOk);
                test.removeEventListener("error", onFail);
                test.removeAttribute("src");
                test.load();
            };
            const onMetadata = () => {
                if (!isFinite(test.duration) || test.duration > MAX_CUSTOM_SKIP_SOUND_DURATION) {
                    cleanup();
                    reject(new SoundTooLongError(`audio duration ${test.duration}s`));
                }
            };
            const onOk = () => {
                cleanup();
                resolve(test.duration);
            };
            const onFail = () => {
                cleanup();
                reject(new Error("audio decode failed"));
            };
            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error("audio validation timed out"));
            }, 5000);
            test.addEventListener("loadedmetadata", onMetadata);
            test.addEventListener("canplaythrough", onOk);
            test.addEventListener("error", onFail);
            test.src = dataUrl;
        });

    const onFileChosen = async () => {
        const file = fileInput.files?.[0];
        if (!file) return;

        stopPreview();

        if (file.size > MAX_CUSTOM_SKIP_SOUND_SIZE) {
            alert(chrome.i18n.getMessage("customSkipSoundTooLarge"));
        } else {
            const dataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as string);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(file);
            });

            try {
                await validateAudioDataUrl(dataUrl);
                Config.local.customSkipSound = { dataUrl, name: file.name };
                updateStatus();
            } catch (error) {
                alert(
                    error instanceof SoundTooLongError
                        ? chrome.i18n.getMessage("customSkipSoundTooLong", [String(MAX_CUSTOM_SKIP_SOUND_DURATION)])
                        : chrome.i18n.getMessage("customSkipSoundInvalid"),
                );
            }
        }

        fileInput.value = "";
    };

    chooseButton.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => void onFileChosen());
    playButton.addEventListener("click", preview);
    resetButton.addEventListener("click", () => {
        stopPreview();
        Config.local.customSkipSound = null;
        updateStatus();
    });
    Config.configLocalListeners.push((changes) => {
        if (!changes.customSkipSound) return;
        stopPreview();
        updateStatus();
    });
    Config.configSyncListeners.push((changes) => {
        if (changes.audioNotificationOnSkip && !Config.config.audioNotificationOnSkip) stopPreview();
    });

    updateStatus();
}

function setupCacheManagement(element: HTMLElement) {
    const refreshButton = element.querySelector("#refreshCacheStats") as HTMLElement;
    const clearButton = element.querySelector("#clearAllCache") as HTMLElement;

    refreshCacheStats();
    refreshButton?.addEventListener("click", refreshCacheStats);
    clearButton?.addEventListener("click", () => {
        const confirmMessage = clearButton.getAttribute("data-confirm-message");
        if (confirmMessage && !confirm(chrome.i18n.getMessage(confirmMessage))) {
            return;
        }
        clearAllCache();
    });
}

function refreshCacheStats() {
    if (!Config.config?.enableCache) {
        updateCacheStatsDisplay({
            segments: { entryCount: 0, sizeBytes: 0, dailyStats: { date: "", hits: 0, sizeBytes: 0 } },
            videoLabels: { entryCount: 0, sizeBytes: 0, dailyStats: { date: "", hits: 0, sizeBytes: 0 } },
        });
        return;
    }

    chrome.runtime.sendMessage({ message: "getCacheStats" }, (response) => {
        if (response?.stats) {
            updateCacheStatsDisplay(response.stats);
        } else {
            updateCacheStatsDisplay({
                segments: { entryCount: 0, sizeBytes: 0, dailyStats: { date: "", hits: 0, sizeBytes: 0 } },
                videoLabels: { entryCount: 0, sizeBytes: 0, dailyStats: { date: "", hits: 0, sizeBytes: 0 } },
            });
        }
    });
}

function clearAllCache() {
    chrome.runtime.sendMessage({ message: "clearAllCache" }, (response) => {
        const error = chrome.runtime.lastError;
        if (response?.ok) {
            showMessage(chrome.i18n.getMessage("clearAllCacheSuccess"), "success");
            refreshCacheStats();
        } else {
            const detail = error?.message || response?.error;
            showMessage(`${chrome.i18n.getMessage("clearAllCacheFailed")}${detail ? `: ${detail}` : ""}`, "error");
        }
    });
}

function updateCacheStatsDisplay(stats: { segments: CacheStats; videoLabels: CacheStats }) {
    const segmentSizeElement = document.getElementById("segmentCacheSize");
    const segmentEntriesElement = document.getElementById("segmentCacheEntries");
    const segmentHitsElement = document.getElementById("segmentCacheHits");
    const segmentDataRetrievedElement = document.getElementById("segmentCacheDataRetrieved");

    const videoLabelSizeElement = document.getElementById("videoLabelCacheSize");
    const videoLabelEntriesElement = document.getElementById("videoLabelCacheEntries");
    const videoLabelHitsElement = document.getElementById("videoLabelCacheHits");
    const videoLabelDataRetrievedElement = document.getElementById("videoLabelDataRetrieved");

    const totalSizeElement = document.getElementById("totalCacheSize");
    const totalEntriesElement = document.getElementById("totalCacheEntries");
    const totalHitsElement = document.getElementById("totalCacheHits");
    const totalDataRetrievedElement = document.getElementById("totalDataRetrieved");

    if (segmentSizeElement) segmentSizeElement.textContent = Math.round(stats.segments.sizeBytes / 1024).toString();
    if (segmentEntriesElement) segmentEntriesElement.textContent = stats.segments.entryCount.toString();
    if (segmentHitsElement) segmentHitsElement.textContent = stats.segments.dailyStats?.hits.toString();
    if (segmentDataRetrievedElement)
        segmentDataRetrievedElement.textContent = Math.round(stats.segments.dailyStats?.sizeBytes / 1024).toString();

    if (videoLabelSizeElement)
        videoLabelSizeElement.textContent = Math.round(stats.videoLabels.sizeBytes / 1024).toString();
    if (videoLabelEntriesElement) videoLabelEntriesElement.textContent = stats.videoLabels.entryCount.toString();
    if (videoLabelHitsElement) videoLabelHitsElement.textContent = stats.videoLabels.dailyStats?.hits.toString();
    const videoLabelDataEl = videoLabelDataRetrievedElement || document.getElementById("videoLabelCacheDataRetrieved");
    if (videoLabelDataEl)
        videoLabelDataEl.textContent = Math.round(stats.videoLabels.dailyStats?.sizeBytes / 1024).toString();

    if (totalSizeElement)
        totalSizeElement.textContent = Math.round(
            (stats.segments.sizeBytes + stats.videoLabels.sizeBytes) / 1024,
        ).toString();
    if (totalEntriesElement)
        totalEntriesElement.textContent = (stats.segments.entryCount + stats.videoLabels.entryCount).toString();
    if (totalHitsElement)
        totalHitsElement.textContent = (
            stats.segments.dailyStats?.hits + stats.videoLabels.dailyStats?.hits
        ).toString();
    const totalDataEl = totalDataRetrievedElement || document.getElementById("totalCacheDataRetrieved");
    if (totalDataEl)
        totalDataEl.textContent = Math.round(
            (stats.segments.dailyStats?.sizeBytes + stats.videoLabels.dailyStats?.sizeBytes) / 1024,
        ).toString();
}
