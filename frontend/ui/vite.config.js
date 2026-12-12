import { readFileSync } from 'node:fs'
import vuetify from 'vite-plugin-vuetify'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
    plugins: [vue(), vuetify({ autoImport: true }), {
        name: 'privacy-page',
        generateBundle() {
            this.emitFile({ type: 'asset', fileName: 'privacy/index.html',
                source: readFileSync(new URL('../browser/templates/privacy.html', import.meta.url)) })
        },
    }],
})
