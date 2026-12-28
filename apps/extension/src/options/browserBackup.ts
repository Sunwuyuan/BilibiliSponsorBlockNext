import {
    backupBrowserAccount,
    BackupLocked,
    browserBackupEnabled,
    browserBackups,
    changeBackupPassword,
    removeBrowserBackup,
    restoreBrowserAccount,
    setBrowserBackupEnabled,
} from "../backup/browserAccount";
import { ACCOUNT_BACKUP_PREFIX } from "../backup/browserKeys";
import Config from "../config";

export function setupBrowserBackupOptions(root: HTMLElement) {
    const msg = (id: string) => chrome.i18n.getMessage("browserBackup" + id);
    const input = (id: string) => root.querySelector<HTMLInputElement>("#browser" + id);
    const button = (id: string) => root.querySelector<HTMLButtonElement>("#browser" + id);
    const enabled = input("BackupEnabled");
    const password = input("Password");
    const next = input("New");
    const repeat = input("Repeat");
    const accounts = root.querySelector<HTMLSelectElement>("#browserAccounts");
    const status = root.querySelector<HTMLElement>("#browserStatus");
    let busy = false;

    async function refresh() {
        const [{ records, guard }, active] = await Promise.all([browserBackups(), browserBackupEnabled()]);
        const current = Config.local.signingAccount?.key;
        const selected = accounts.value || current;
        enabled.checked = active;
        enabled.disabled = false;
        accounts.replaceChildren();
        for (const { key, created } of records) {
            const item = new Option(
                `${key.slice(0, 12)}…${key.slice(-8)} · ${new Date(created).toLocaleString()}`,
                key,
            );
            item.selected = selected === key;
            accounts.add(item);
        }
        if (!records.length) accounts.add(new Option(msg("Empty"), ""));
        accounts.disabled = button("Delete").disabled = button("Restore").disabled = !records.length;
        button("Save").disabled = !active;
        root.querySelector("#browserProtection").textContent = msg(guard ? "Protected" : "Plain");
        root.querySelector("#browserPasswordField").classList.toggle("hidden", !guard);
        button("Unprotect").classList.toggle("hidden", !guard);
        status.dataset.state = "";
        status.textContent = !active ? msg("Paused") : current ? msg(records.some((r) => r.key === current) ? "Saved" : "Pending") : "";
    }

    async function run(operation?: () => Promise<string>) {
        if (busy) return;
        busy = true;
        root.inert = true;
        try {
            const result = await operation?.();
            await refresh();
            if (result) {
                status.dataset.state = "success";
                status.textContent = msg(result);
            }
        } catch (error) {
            await refresh().catch(() => undefined);
            status.dataset.state = "error";
            status.textContent = msg(error instanceof BackupLocked ? "Locked" : "Failed");
        } finally {
            if (operation) password.value = next.value = repeat.value = "";
            busy = false;
            root.inert = false;
        }
    }

    const save = async () => ((await backupBrowserAccount(password.value)) === "empty" ? "NoAccount" : "Saved");
    enabled.onchange = () =>
        void run(async () => {
            await setBrowserBackupEnabled(enabled.checked);
            return enabled.checked ? save() : "Paused";
        });
    button("Save").onclick = () => void run(save);
    button("Restore").onclick = () => {
        const key = accounts.value;
        if (key && confirm(msg("ConfirmRestore") + "\n" + key))
            void run(async () => {
                await restoreBrowserAccount(key, password.value);
                location.reload();
                return "";
            });
    };
    button("Delete").onclick = () => {
        const key = accounts.value;
        if (key && confirm(msg("ConfirmDelete") + "\n" + key))
            void run(async () => {
                await removeBrowserBackup(key);
                return "Paused";
            });
    };
    button("Protect").onclick = () => {
        if (!next.value || next.value !== repeat.value) {
            status.dataset.state = "error";
            status.textContent = msg("Mismatch");
            return;
        }
        void run(async () => {
            await changeBackupPassword(password.value, next.value);
            password.value = "";
            return enabled.checked ? save() : "Paused";
        });
    };
    button("Unprotect").onclick = () => {
        if (confirm(msg("Plain")))
            void run(async () => {
                await changeBackupPassword(password.value, "");
                return "Plain";
            });
    };
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "sync" && Object.keys(changes).some((name) => name.startsWith(ACCOUNT_BACKUP_PREFIX))) void run();
    });
    void run();
}
