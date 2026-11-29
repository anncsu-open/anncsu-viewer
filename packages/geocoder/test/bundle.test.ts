import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileFetch } from './helpers/fileFetch'

const ROOT = fileURLToPath(new URL('./fixtures/', import.meta.url))
const CONFIG = fileURLToPath(new URL('../vite.bundle.config.ts', import.meta.url))
const VACONE = 'http://fixtures.test/vacone/indirizzi-index/collection.json'

describe('single-file bundle', () => {
  let outDir: string
  let files: string[]
  let text: string
  let bundle: Record<string, unknown>

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'anncsu-geocoder-bundle-'))
    await build({
      configFile: CONFIG,
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
    })
    files = await readdir(outDir)
    text = await readFile(join(outDir, 'anncsu-geocoder.js'), 'utf8')
    bundle = await import(/* @vite-ignore */ pathToFileURL(join(outDir, 'anncsu-geocoder.js')).href)
  }, 60_000)

  afterAll(async () => {
    if (outDir) await rm(outDir, { recursive: true, force: true })
  })

  it('is one JavaScript file', () => {
    expect(files).toEqual(['anncsu-geocoder.js'])
  })

  it('inlines its dependencies and has no bare import', () => {
    expect(text).not.toMatch(/from\s*["']hyparquet["']/)
    expect(text).not.toMatch(/from\s*["']fzstd["']/)
    expect(text).not.toMatch(/from\s*["']maplibre-gl["']/)
    expect(text).not.toMatch(/\bimport\s*\(\s*["'][^./]/)
    expect(text).not.toMatch(/(?:^|[;}\n])\s*import\s*(?:[^("'][^"']*from\s*)?["'][^./]/)
  })

  it('exports the public functions and classes', () => {
    expect(Object.keys(bundle)).toEqual(
      expect.arrayContaining([
        'AddressSearchControl',
        'createGeocoder',
        'declaresExtension',
        'openAddresses',
        'openFromCollection',
        'openGazetteer',
      ]),
    )
  })

  it('searches a collection read from fixtures', async () => {
    const open = bundle.openFromCollection as typeof import('../src/index').openFromCollection
    const result = await open(VACONE, { fetch: fileFetch(ROOT) })
    if (!('search' in result)) throw new Error(`unsupported: ${result.unsupported}`)
    expect(result.search.kind).toBe('addresses')
    if (result.search.kind !== 'addresses') return
    const found = await result.search.addresses.suggest(
      result.search.codiceIstat,
      'via san giovanni 1',
    )
    expect(found.map((item) => item.label)).toContain('VIA SAN GIOVANNI 1')
  })
})
