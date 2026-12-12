export function injectDocumentScript() {
    const docScript = document.createElement("script");
    docScript.id = "sponsorblock-document-script";
    docScript.src = chrome.runtime.getURL("js/document.js");

    const head = document.head || document.documentElement;
    const existingScript = document.getElementById("sponsorblock-document-script");
    if (head && !existingScript) {
        head.appendChild(docScript);
    }
}
