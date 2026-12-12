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

export function localizeHtmlPage(): void {
    const translate = (text: string) => text.replace(/__MSG_(\w+)__/g, (_, key) => chrome.i18n.getMessage(key));
    document.title = translate(document.title);
    const body = document.querySelector(".sponsorBlockPageBody");
    if (!body) return;
    for (const element of [body, ...body.querySelectorAll("[aria-label], [placeholder], [title]")]) {
        for (const name of ["aria-label", "placeholder", "title"]) {
            const value = element.getAttribute(name);
            if (value?.includes("__MSG_")) element.setAttribute(name, translate(value));
        }
    }
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const placeholders: Text[] = [];
    while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (node.data.includes("__MSG_") && !node.parentElement?.closest("script, style")) placeholders.push(node);
    }
    for (const node of placeholders) {
        const parts = node.data.split(/(__MSG_\w+__)/g);
        const fragment = document.createDocumentFragment();
        for (const part of parts) {
            const lines = part.startsWith("__MSG_") ? translate(part).split("\n") : [part];
            lines.forEach((line, i) => {
                if (i) fragment.append(document.createElement("br"));
                fragment.append(line);
            });
        }
        node.replaceWith(fragment);
    }
}
