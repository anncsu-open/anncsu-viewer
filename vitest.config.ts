import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

// The package's exports point to dist/, which CI does not build, so the three
// entries resolve to the sources. Exact patterns keep '/gazetteer' from being
// caught by the bare package name.
const geocoderSrc = (file: string) =>
  fileURLToPath(new URL(`./packages/geocoder/src/${file}`, import.meta.url))

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      { find: /^@anncsu-open\/geocoder$/, replacement: geocoderSrc('index.ts') },
      { find: /^@anncsu-open\/geocoder\/gazetteer$/, replacement: geocoderSrc('gazetteer-entry.ts') },
      { find: /^@anncsu-open\/geocoder\/addresses$/, replacement: geocoderSrc('addresses-entry.ts') },
    ],
  },
  test: {
    environment: 'happy-dom',
    // Playwright runs the e2e tests; the packages have their own vitest config.
    exclude: [...configDefaults.exclude, 'e2e/**', 'packages/**'],
  },
})
