import { fileURLToPath, URL } from 'node:url'
import path from 'node:path'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'
import tailwindcss from '@tailwindcss/vite'
import sirv from 'sirv'

// The package's exports point to dist/, which CI does not build, so the three
// entries resolve to the sources. Exact patterns keep '/gazetteer' from being
// caught by the bare package name.
const geocoderSrc = (file: string) =>
  fileURLToPath(new URL(`./packages/geocoder/src/${file}`, import.meta.url))

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    vueDevTools(),
    tailwindcss(),
    {
      name: 'serve-data',
      configureServer(server) {
        const dataDir = path.resolve(import.meta.dirname, 'data')
        server.middlewares.use('/data', sirv(dataDir, { single: false }))
      },
    },
  ],
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      { find: /^@anncsu-open\/geocoder$/, replacement: geocoderSrc('index.ts') },
      { find: /^@anncsu-open\/geocoder\/gazetteer$/, replacement: geocoderSrc('gazetteer-entry.ts') },
      { find: /^@anncsu-open\/geocoder\/addresses$/, replacement: geocoderSrc('addresses-entry.ts') },
      { find: /^@anncsu-open\/geocoder\/maplibre$/, replacement: geocoderSrc('maplibre-entry.ts') },
    ],
  },
})
