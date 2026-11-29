import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// One minified ESM file with `hyparquet` and `fzstd` inlined, for pages that
// cannot install the package. Nothing is external, and the control never
// imports `maplibre-gl`, so the file has no bare import.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: {
    outDir: 'dist/bundle',
    emptyOutDir: true,
    minify: true,
    sourcemap: false,
    lib: {
      entry: 'src/bundle-entry.ts',
      formats: ['es'],
      fileName: 'anncsu-geocoder',
    },
  },
})
