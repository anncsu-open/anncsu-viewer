import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { declaresExtension, openFromCollection, type CollectionSearch } from '../src/index'
import { fileFetch } from './helpers/fileFetch'

const ROOT = fileURLToPath(new URL('./fixtures/', import.meta.url))
const ORIGIN = 'http://fixtures.test/'
const GAZETTEER = `${ORIGIN}data/gazetteer/collection.json`
const ADDRESSES = `${ORIGIN}data/indirizzi-index/collection.json`
const VACONE = `${ORIGIN}vacone/indirizzi-index/collection.json`
const SEVERAL = `${ORIGIN}edge-cases/indirizzi-index/collection.json`

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

function found(result: Awaited<ReturnType<typeof openFromCollection>>): CollectionSearch {
  if (!('search' in result)) throw new Error(`unsupported: ${result.unsupported}`)
  return result.search
}

describe('declaresExtension', () => {
  it('matches the schema URL path and the major version', () => {
    const address = (url: string) => declaresExtension({ stac_extensions: [url] }, 'address-index')
    expect(address('https://stac-extensions.github.io/address-index/v0.2.0/schema.json')).toBe(true)
    expect(
      address(
        'https://raw.githubusercontent.com/anncsu-open/anncsu-viewer/main/geocoding/address-index/v0.1.0/schema.json',
      ),
    ).toBe(true)
    expect(address('https://stac-extensions.github.io/address-index/v1.0.0/schema.json')).toBe(
      false,
    )
    const gazetteer = (url: string) => declaresExtension({ stac_extensions: [url] }, 'gazetteer')
    expect(gazetteer('https://cholmes.github.io/stac-gazetteer/gazetteer/v1.0.0/schema.json')).toBe(
      true,
    )
    expect(gazetteer('https://cholmes.github.io/stac-gazetteer/gazetteer/v2.0.0/schema.json')).toBe(
      false,
    )
  })

  it('is false without a list of extensions', () => {
    expect(declaresExtension({}, 'gazetteer')).toBe(false)
    expect(declaresExtension({ stac_extensions: 'address-index' }, 'address-index')).toBe(false)
    expect(declaresExtension({ stac_extensions: [3, null] }, 'address-index')).toBe(false)
  })
})

describe('openFromCollection', () => {
  it('opens a geocoder from the address index and its related gazetteer', async () => {
    const search = found(await openFromCollection(ADDRESSES, { fetch: fileFetch(ROOT) }))
    expect(search.kind).toBe('geocoder')
    if (search.kind !== 'geocoder') return
    const [first] = await search.geocoder.suggest('Vacone, via san giovanni 1')
    expect(first.label).toBe('VIA SAN GIOVANNI 1, Vacone')
  })

  it('opens a geocoder from a gazetteer and its related address index', async () => {
    const search = found(await openFromCollection(GAZETTEER, { fetch: fileFetch(ROOT) }))
    expect(search.kind).toBe('geocoder')
  })

  it('opens the addresses of an index with one comune', async () => {
    const search = found(await openFromCollection(VACONE, { fetch: fileFetch(ROOT) }))
    expect(search).toMatchObject({ kind: 'addresses', codiceIstat: '057072' })
  })

  it('reports an index with several comuni and no gazetteer', async () => {
    expect(await openFromCollection(SEVERAL, { fetch: fileFetch(ROOT) })).toEqual({
      unsupported: 'several-comuni',
    })
  })

  it('reports an index with several comuni when its gazetteer answers 404', async () => {
    const files = fileFetch(ROOT)
    files.respond('data/gazetteer/collection.json', 404)
    expect(await openFromCollection(ADDRESSES, { fetch: files })).toEqual({
      unsupported: 'several-comuni',
    })
  })

  it('opens a gazetteer alone when its related link answers 404', async () => {
    const files = fileFetch(ROOT)
    files.respond('data/indirizzi-index/collection.json', 404)
    const search = found(await openFromCollection(GAZETTEER, { fetch: files }))
    expect(search.kind).toBe('gazetteer')
  })

  it('opens the addresses of a single comune when the related link is dead', async () => {
    const files = fileFetch(ROOT)
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url === VACONE) {
        const stac = await (await files(input, init)).json()
        stac.links = [{ rel: 'related', href: '../../gone/collection.json' }]
        return json(stac)
      }
      return files(input, init)
    }
    const search = found(await openFromCollection(VACONE, { fetch }))
    expect(search.kind).toBe('addresses')
  })

  it('reports a collection that declares neither extension', async () => {
    const fetch = async () => json({ type: 'Collection', id: 'x', stac_extensions: [], assets: {} })
    expect(await openFromCollection(`${ORIGIN}x/collection.json`, { fetch })).toEqual({
      unsupported: 'no-extension',
    })
  })

  it('reports a collection that answers 404', async () => {
    const files = fileFetch(ROOT)
    const result = await openFromCollection(`${ORIGIN}nowhere/collection.json`, { fetch: files })
    expect(result).toMatchObject({ unsupported: 'unreachable' })
    expect((result as { detail?: string }).detail).toContain('404')
  })

  it('reports a fetch that rejects, as a CORS failure does', async () => {
    const fetch = async () => {
      throw new TypeError('Failed to fetch')
    }
    const result = await openFromCollection(ADDRESSES, { fetch })
    expect(result).toMatchObject({ unsupported: 'unreachable' })
    expect((result as { detail?: string }).detail).toContain('Failed to fetch')
  })

  it('reports an index whose data files are missing', async () => {
    const files = fileFetch(ROOT)
    const result = await openFromCollection(VACONE, {
      fetch: async (input, init) => {
        const response = await files(input, init)
        if (String(input).endsWith('.parquet')) return new Response(null, { status: 404 })
        return response
      },
    })
    expect(result).toMatchObject({ unsupported: 'unreachable' })
  })

  it('opens a gazetteer alone when its related index has a data file answering 404', async () => {
    const files = fileFetch(ROOT)
    files.respond('data/indirizzi-index/2026-11-02/civici.parquet', 404)
    const search = found(await openFromCollection(GAZETTEER, { fetch: files }))
    expect(search.kind).toBe('gazetteer')
  })

  it('opens the addresses of a single comune when its related gazetteer has a data file answering 404', async () => {
    const files = fileFetch(ROOT)
    files.respond('data/gazetteer/2026-11-02/comuni.parquet', 404)
    // No fixture links the one-comune index to a gazetteer, so the wrapper adds the link.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input) !== VACONE) return files(input, init)
      const stac = await (await files(input, init)).json()
      stac.links = [{ rel: 'related', href: GAZETTEER, type: 'application/json' }]
      return json(stac)
    }
    const search = found(await openFromCollection(VACONE, { fetch }))
    expect(search).toMatchObject({ kind: 'addresses', codiceIstat: '057072' })
  })

  it('reports an index whose access points answer 404, though the collections answer', async () => {
    const files = fileFetch(ROOT)
    files.respond('data/indirizzi-index/2026-11-02/civici.parquet', 404)
    const result = await openFromCollection(ADDRESSES, { fetch: files })
    expect(result).toMatchObject({ unsupported: 'unreachable' })
    expect((result as { detail?: string }).detail).toContain('civici.parquet')
  })

  it('reports a data file whose fetch rejects, as a CORS failure does', async () => {
    const files = fileFetch(ROOT)
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('civici.parquet')) throw new TypeError('Failed to fetch')
      return files(input, init)
    }
    const result = await openFromCollection(ADDRESSES, { fetch })
    expect(result).toMatchObject({ unsupported: 'unreachable' })
    expect((result as { detail?: string }).detail).toContain('civici.parquet')
  })

  it('reports a gazetteer whose file answers 404', async () => {
    const files = fileFetch(ROOT)
    files.respond('data/gazetteer/2026-11-02/comuni.parquet', 404)
    expect(await openFromCollection(GAZETTEER, { fetch: files })).toMatchObject({
      unsupported: 'unreachable',
    })
  })

  it('probes each asset the search reads with one 4-byte range request', async () => {
    const files = fileFetch(ROOT)
    const search = found(await openFromCollection(ADDRESSES, { fetch: files }))
    expect(search.kind).toBe('geocoder')
    const probes = files.log.filter((r) => r.range === 'bytes=0-3')
    expect(probes.map((r) => new URL(r.url).pathname).sort()).toEqual([
      '/data/gazetteer/2026-11-02/comuni.parquet',
      '/data/indirizzi-index/2026-11-02/civici.parquet',
      '/data/indirizzi-index/2026-11-02/vie.parquet',
    ])
    expect(probes.every((r) => r.bytes === 4)).toBe(true)
  })

  it('rejects with the AbortError when the signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      openFromCollection(ADDRESSES, { fetch: fileFetch(ROOT), signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports a data host that ignores Range as unreachable', async () => {
    const files = fileFetch(ROOT)
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      if (headers.has('Range') && String(input).endsWith('.parquet')) {
        // The whole body with 200, as a server that does not know range requests answers.
        return new Response(new Uint8Array(64), { status: 200 })
      }
      return files(input, init)
    }
    const result = await openFromCollection(ADDRESSES, { fetch })
    expect(result).toMatchObject({ unsupported: 'unreachable' })
    expect((result as { detail?: string }).detail).toContain('does not answer range requests')
  })

  it('fetches each collection twice per open, the probe adding no request', async () => {
    const files = fileFetch(ROOT)
    found(await openFromCollection(ADDRESSES, { fetch: files }))
    const collections = files.log.filter((entry) => entry.url.endsWith('collection.json'))
    // Two collections, the index and its gazetteer: one read to find the extension and one
    // by the opener of each, 4 in all (6 before the probe reused the first read).
    expect(collections.map((entry) => entry.url).sort()).toEqual([
      GAZETTEER,
      GAZETTEER,
      ADDRESSES,
      ADDRESSES,
    ])
  })
})
