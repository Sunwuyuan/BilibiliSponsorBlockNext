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
    theme: { defaultTheme: "system" },
    defaults: {
        VBtn: { rounded: "sm", elevation: 0 },
        VTextField: { variant: "outlined", hideDetails: "auto" },
        VSelect: { variant: "outlined", hideDetails: "auto" },
    },
});
createApp(App).use(vuetify).mount("#app");
