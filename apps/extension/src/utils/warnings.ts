import { objectToURI } from ".";
import Config from "../config";
import GenericNotice, { NoticeOptions } from "../render/GenericNotice";
import { asyncRequestToServer } from "../requests/requests";
import { currentPublicUserID } from "../requests/user";

export interface ChatConfig {
    displayName: string;
    composerInitialValue?: string;
    customDescription?: string;
}

export async function openWarningDialog(): Promise<void> {
    const userInfo = await asyncRequestToServer("GET", "/api/userInfo", {
        publicUserID: await currentPublicUserID(),
        values: ["warningReason", "userName"],
    });

    if (userInfo.ok) {
        const warningReason = JSON.parse(userInfo.responseText)?.warningReason;
        const userName = JSON.parse(userInfo.responseText)?.userName || "";
        const publicUserID = await currentPublicUserID();

        let notice: GenericNotice = null;
        const options: NoticeOptions = {
            title: chrome.i18n.getMessage("deArrowMessageReceived"),
            textBoxes: [
                {
                    text: chrome.i18n.getMessage("warningChatInfo"),
                    icon: null,
                },
                ...warningReason.split("\n").map((reason) => ({
                    text: reason,
                    icon: null,
                })),
            ],
            buttons: [
                {
                    name: chrome.i18n.getMessage("questionButton"),
                    listener: () =>
                        openChat({
                            displayName: `${userName ? userName : ``}${
                                userName !== publicUserID ? ` | ${publicUserID}` : ``
                            }`,
                        }),
                },
                {
                    name: chrome.i18n.getMessage("warningConfirmButton"),
                    listener: async () => {
                        const result = await asyncRequestToServer("POST", "/api/warnUser", {
                            userID: Config.config.userID,
                            enabled: false,
                        });

                        if (result.ok) {
                            notice?.close();
                        } else {
                            alert(`${chrome.i18n.getMessage("warningError")} ${result.status}`);
                        }
                    },
                },
            ],
            timed: false,
        };

        notice = new GenericNotice("warningNotice", options);
    }
}

export function openChat(config: ChatConfig): void {
    window.open("https://chat.sponsor.ajay.app/#" + objectToURI("", config, false));
}
