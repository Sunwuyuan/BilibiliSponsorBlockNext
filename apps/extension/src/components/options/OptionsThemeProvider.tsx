import { ConfigProvider, theme } from "antd";
import * as React from "react";
import Config from "../../config";
import { StorageChangesObject } from "../../config/config";

export function OptionsThemeProvider({ children }: { children: React.ReactNode }): React.ReactElement {
    const [darkMode, setDarkMode] = React.useState<boolean>(() => Boolean(Config.config?.darkMode ?? true));

    React.useEffect(() => {
        if (!Array.isArray(Config.configSyncListeners)) return undefined;
        const listener = (changes: StorageChangesObject) => {
            if ("darkMode" in changes) {
                setDarkMode(Boolean(Config.config?.darkMode));
            }
        };
        if (!Config.configSyncListeners.includes(listener)) {
            Config.configSyncListeners.push(listener);
        }
        return () => {
            const idx = Config.configSyncListeners.indexOf(listener);
            if (idx >= 0) Config.configSyncListeners.splice(idx, 1);
        };
    }, []);

    return (
        <ConfigProvider
            theme={{
                algorithm: darkMode ? theme.darkAlgorithm : theme.defaultAlgorithm,
                token: {
                    colorPrimary: "#0093c4",
                    borderRadius: 8,
                    fontSize: 13,
                    fontFamily:
                        'PingFang SC, "Noto Sans SC", HarmonyOS_Regular, -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif',
                },
                components: {
                    Card: {
                        headerFontSize: 15,
                        paddingLG: 18,
                    },
                },
            }}
        >
            {children}
        </ConfigProvider>
    );
}

export default OptionsThemeProvider;
