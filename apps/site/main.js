import { createApp } from "vue";
import { createVuetify } from "vuetify";
import { aliases, mdi } from "vuetify/iconsets/mdi-svg";
import { zhHans } from "vuetify/locale";
import "vuetify/styles";
import "./style.css";
import App from "./App.vue";

const vuetify = createVuetify({
    locale: { locale: "zhHans", messages: { zhHans } },
    icons: { defaultSet: "mdi", aliases, sets: { mdi } },
    theme: {
        defaultTheme: "system",
        themes: {
            light: {
                colors: {
                    primary: "#006b8f",
                    secondary: "#475569",
                    background: "#f4f6f8",
                    surface: "#ffffff",
                    "surface-variant": "#eef2f6",
                    success: "#1f883d",
                    warning: "#b45309",
                    error: "#cf222e",
                    info: "#0284c7",
                },
            },
            dark: {
                colors: {
                    primary: "#63c7e6",
                    secondary: "#94a3b8",
                    background: "#121619",
                    surface: "#1a2024",
                    "surface-variant": "#242c31",
                    success: "#3fb950",
                    warning: "#d29922",
                    error: "#f85149",
                    info: "#38bdf8",
                },
            },
        },
    },
    defaults: {
        VCard: { variant: "flat", border: true, rounded: "lg" },
        VBtn: { rounded: "md", elevation: 0 },
        VChip: { rounded: "md", size: "small", variant: "tonal" },
        VAlert: { rounded: "lg", variant: "tonal" },
        VTextField: { variant: "outlined", density: "comfortable", hideDetails: "auto" },
        VSelect: { variant: "outlined", density: "comfortable", hideDetails: "auto" },
        VPagination: { totalVisible: 5, density: "comfortable" },
    },
});
createApp(App).use(vuetify).mount("#app");
