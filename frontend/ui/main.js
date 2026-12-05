import { createApp } from 'vue'
import { createVuetify } from 'vuetify'
import { aliases, mdi } from 'vuetify/iconsets/mdi-svg'
import { zhHans } from 'vuetify/locale'
import 'vuetify/styles'
import './style.css'
import App from './App.vue'

const themes = {
    paper: {
        dark: false,
        colors: { background: '#F8F8F4', surface: '#F8F8F4', primary: '#166654', 'on-background': '#192922', 'on-surface': '#192922' },
    },
    night: {
        dark: true,
        colors: { background: '#151D19', surface: '#151D19', primary: '#96DCC4', 'on-background': '#E8EEE7', 'on-surface': '#E8EEE7' },
    },
}
const vuetify = createVuetify({
    locale: { locale: 'zhHans', messages: { zhHans } },
    icons: { defaultSet: 'mdi', aliases, sets: { mdi } },
    theme: { defaultTheme: localStorage.getItem('site-theme') === 'night' ? 'night' : 'paper', themes },
    defaults: {
        VBtn: { rounded: 'sm', elevation: 0 },
        VTextField: { variant: 'outlined', hideDetails: 'auto' },
        VSelect: { variant: 'outlined', hideDetails: 'auto' },
    },
})
createApp(App).use(vuetify).mount('#app')
