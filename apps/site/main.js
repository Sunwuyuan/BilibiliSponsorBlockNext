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
            light: { colors: { primary: "#006783", background: "#f5f7f8", surface: "#ffffff" } },
            dark: { colors: { primary: "#80cee5", background: "#141819", surface: "#1e2325" } },
        },
    },
    defaults: {
        VBtn: { rounded: "sm", elevation: 0 },
        VTextField: { variant: "outlined", hideDetails: "auto" },
        VSelect: { variant: "outlined", hideDetails: "auto" },
        VPagination: { totalVisible: 5, density: "comfortable" },
    },
});
createApp(App).use(vuetify).mount("#app");
