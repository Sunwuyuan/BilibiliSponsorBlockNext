/**
 * @jest-environment jsdom
 */
import { localizeHtmlPage } from "../src/utils/setup";

describe("localizeHtmlPage", () => {
    beforeEach(() => {
        const messages: Record<string, string> = {
            singleLine: "自动跳过片段",
            multiLine: "第一行\n第二行",
        };
        (globalThis as unknown as { chrome: unknown }).chrome = {
            i18n: {
                getMessage: (key: string) => messages[key] || "",
            },
        };
    });

    test("preserves HTML formatting newlines as whitespace without inserting <br>, and only inserts <br> for message newlines outside option/textarea", () => {
        document.body.className = "sponsorBlockPageBody";
        document.body.innerHTML = `
            <label id="formatted-label">
                __MSG_singleLine__
            </label>
            <div id="multiline-msg">__MSG_multiLine__</div>
            <select><option id="opt-msg">__MSG_multiLine__</option></select>
        `;

        localizeHtmlPage();

        const label = document.getElementById("formatted-label")!;
        expect(label.querySelectorAll("br")).toHaveLength(0);
        expect(label.textContent?.trim()).toBe("自动跳过片段");

        const multi = document.getElementById("multiline-msg")!;
        expect(multi.querySelectorAll("br")).toHaveLength(1);
        expect(multi.innerHTML).toBe("第一行<br>第二行");

        const opt = document.getElementById("opt-msg")!;
        expect(opt.querySelectorAll("br")).toHaveLength(0);
        expect(opt.textContent).toBe("第一行\n第二行");
    });
});
