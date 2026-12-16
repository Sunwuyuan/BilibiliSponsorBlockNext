export function generateUserID(length = 36): string {
    const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let result = "";
    const cryptoFuncs = typeof window === "undefined" ? crypto : window.crypto;
    if (cryptoFuncs && cryptoFuncs.getRandomValues) {
        const values = new Uint32Array(length);
        cryptoFuncs.getRandomValues(values);
        for (let i = 0; i < length; i++) {
            result += charset[values[i] % charset.length];
        }
        return result;
    } else {
        for (let i = 0; i < length; i++) {
            result += charset[Math.floor(Math.random() * charset.length)];
        }
        return result;
    }
}

const MESSAGE_TOKEN_PATTERN = /__MSG_(\w+)__/g;

function replaceMessageTokens(text: string): string {
    return text.replace(MESSAGE_TOKEN_PATTERN, (_match, key: string) => chrome.i18n.getMessage(key) || "");
}

function appendMessageLines(fragment: DocumentFragment, message: string): void {
    const parts = message.split(/\r?\n/);
    parts.forEach((part, index) => {
        if (index > 0) {
            fragment.appendChild(document.createElement("br"));
        }
        if (part.length > 0) {
            fragment.appendChild(document.createTextNode(part));
        }
    });
}

function localizeTextNode(textNode: Text): void {
    const raw = textNode.nodeValue ?? "";
    const parentTag = textNode.parentElement?.tagName;
    if (parentTag === "OPTION" || parentTag === "TEXTAREA") {
        textNode.nodeValue = replaceMessageTokens(raw);
        return;
    }

    // Only newlines from translated i18n messages should become <br>; HTML formatting newlines stay literal whitespace.
    const fragment = document.createDocumentFragment();
    const pattern = new RegExp(MESSAGE_TOKEN_PATTERN.source, "g");
    let lastIndex = 0;
    let hasMessageNewline = false;
    let plainText = "";
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(raw)) !== null) {
        const prefix = raw.slice(lastIndex, match.index);
        if (prefix.length > 0) {
            fragment.appendChild(document.createTextNode(prefix));
            plainText += prefix;
        }

        const message = chrome.i18n.getMessage(match[1]) || "";
        if (message.includes("\n")) {
            hasMessageNewline = true;
            appendMessageLines(fragment, message);
        } else if (message.length > 0) {
            fragment.appendChild(document.createTextNode(message));
            plainText += message;
        }

        lastIndex = match.index + match[0].length;
    }

    const suffix = raw.slice(lastIndex);
    if (!hasMessageNewline) {
        textNode.nodeValue = plainText + suffix;
        return;
    }

    if (suffix.length > 0) {
        fragment.appendChild(document.createTextNode(suffix));
    }
    textNode.replaceWith(fragment);
}

export function localizeHtmlPage(): void {
    document.title = replaceMessageTokens(document.title);
    const body = document.querySelector(".sponsorBlockPageBody");
    if (!body) return;
    for (const element of [body, ...body.querySelectorAll("[aria-label], [placeholder], [title]")]) {
        for (const name of ["aria-label", "placeholder", "title"]) {
            const value = element.getAttribute(name);
            if (value?.includes("__MSG_")) element.setAttribute(name, replaceMessageTokens(value));
        }
    }
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const placeholders: Text[] = [];
    while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (node.data.includes("__MSG_") && !node.parentElement?.closest("script, style")) placeholders.push(node);
    }
    for (const node of placeholders) {
        localizeTextNode(node);
    }
}
