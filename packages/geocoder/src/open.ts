// Opens the search a STAC Collection supports, from its URL alone: the
// address index, the gazetteer, or both through the collection's `related`
// links.

import { openAddresses, type Addresses } from './addresses.js'
import { createGeocoder, type Geocoder } from './geocoder.js'
import { openGazetteer, type Gazetteer } from './gazetteer.js'

export type ExtensionName = 'address-index' | 'gazetteer'

const SCHEMAS: Record<ExtensionName, RegExp> = {
  'address-index': /\/address-index\/v0\.[^/]+\/schema\.json$/,
  gazetteer: /\/gazetteer\/v1\.[^/]+\/schema\.json$/,
}

/** Whether `stac_extensions` lists the schema of `name`, by URL path and major version. */
export function declaresExtension(
  stac: { stac_extensions?: unknown },
  name: ExtensionName,
): boolean {
  const list = stac?.stac_extensions
  return (
    Array.isArray(list) && list.some((item) => typeof item === 'string' && SCHEMAS[name].test(item))
  )
}

export type CollectionSearch =
  | { kind: 'geocoder'; geocoder: Geocoder; gazetteer: Gazetteer; addresses: Addresses }
  | { kind: 'addresses'; addresses: Addresses; codiceIstat: string }
  | { kind: 'gazetteer'; gazetteer: Gazetteer }

export type UnsupportedReason = 'no-extension' | 'several-comuni' | 'unreachable'

export type OpenResult =
  { search: CollectionSearch } | { unsupported: UnsupportedReason; detail?: string }

export interface OpenFromCollectionOptions {
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

interface Stac {
  stac_extensions?: unknown
  links?: unknown
  assets?: unknown
}

/** A failure of the collection or of the files the search needs. */
class Unreachable extends Error {}

/**
 * Opens the search that the collection at `url` supports. The `related`
 * links and asset hrefs resolve against `url`. A collection that cannot be
 * read gives `{ unsupported: 'unreachable' }` and never a rejection, except
 * when `signal` is aborted: then the call rejects with the abort reason.
 */
export async function openFromCollection(
  url: string,
  { fetch = globalThis.fetch, signal }: OpenFromCollectionOptions = {},
): Promise<OpenResult> {
  try {
    const stac = await readStac(url, fetch, signal)
    const isAddresses = declaresExtension(stac, 'address-index')
    const isGazetteer = declaresExtension(stac, 'gazetteer')
    if (!isAddresses && !isGazetteer) return { unsupported: 'no-extension' }

    const wanted: ExtensionName = isGazetteer ? 'address-index' : 'gazetteer'
    const related = await findRelated(stac, url, wanted, fetch, signal)
    const gazetteerAt = (at: string) => guarded(at, () => openGazetteer({ url: at, fetch, signal }))
    const addressesAt = (at: string) => guarded(at, () => openAddresses({ url: at, fetch, signal }))
    // The collection's own files must open and answer; a related collection whose
    // link, files or data host fail is dropped.
    const optional = async <T>(open: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await open()
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error
        return undefined
      }
    }
    // The files are opened lazily, so a data host that fails would show at the first search.
    // The probe works from the collection JSON already read, not from a new request.
    const gazetteerProbe = (at: string, read: Stac) =>
      probe(at, read, ['gazetteer-index'], fetch, signal)
    const addressesProbe = (at: string, read: Stac) =>
      probe(at, read, ['address-streets', 'address-points'], fetch, signal)

    let gazetteer: Gazetteer | undefined
    let addresses: Addresses | undefined
    if (isGazetteer) {
      ;[gazetteer] = await Promise.all([gazetteerAt(url), gazetteerProbe(url, stac)])
      if (related) {
        addresses = await optional(async () => {
          const [opened] = await Promise.all([
            addressesAt(related.url),
            addressesProbe(related.url, related.stac),
          ])
          return opened
        })
      }
    } else {
      ;[addresses] = await Promise.all([addressesAt(url), addressesProbe(url, stac)])
      if (related) {
        gazetteer = await optional(async () => {
          const [opened] = await Promise.all([
            gazetteerAt(related.url),
            gazetteerProbe(related.url, related.stac),
          ])
          return opened
        })
      }
    }
    if (gazetteer && addresses) {
      return {
        search: {
          kind: 'geocoder',
          geocoder: createGeocoder({ gazetteer, addresses }),
          gazetteer,
          addresses,
        },
      }
    }
    if (gazetteer) return { search: { kind: 'gazetteer', gazetteer } }
    const codes = await guarded(url, () => addresses!.comuni({ signal }))
    if (codes.length === 1)
      return { search: { kind: 'addresses', addresses: addresses!, codiceIstat: codes[0] } }
    if (codes.length === 0)
      return { unsupported: 'unreachable', detail: `${url}: the index holds no comune` }
    return { unsupported: 'several-comuni' }
  } catch (error) {
    if (signal?.aborted || isAbort(error)) throw error
    if (error instanceof Unreachable) return { unsupported: 'unreachable', detail: error.message }
    throw error
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** Runs `step`, turning any failure that is not an abort into `Unreachable`. */
async function guarded<T>(url: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step()
  } catch (error) {
    if (isAbort(error)) throw error
    throw new Unreachable(describeError(url, error))
  }
}

function describeError(url: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  // The package's own errors already name the URL.
  return message.includes(url) ? message : `${url}: ${message}`
}

async function readStac(
  url: string,
  fetch: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<Stac> {
  return guarded(url, async () => {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return (await response.json()) as Stac
  })
}

/** The first `related` link whose target declares the extension `wanted`, with the JSON read. A target that cannot be read is skipped. */
async function findRelated(
  stac: Stac,
  base: string,
  wanted: ExtensionName,
  fetch: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<{ url: string; stac: Stac } | undefined> {
  if (!Array.isArray(stac.links)) return undefined
  const root = new URL(base, globalThis.location?.href)
  for (const link of stac.links) {
    if (link?.rel !== 'related' || typeof link.href !== 'string') continue
    const target = new URL(link.href, root).href
    try {
      const read = await readStac(target, fetch, signal)
      if (declaresExtension(read, wanted)) return { url: target, stac: read }
    } catch (error) {
      if (!(error instanceof Unreachable)) throw error
    }
  }
  return undefined
}

/**
 * Reads the first 4 bytes of each asset of `stac` with one of `roles`, to learn that the
 * data host answers range requests. Only 206 passes: a 200 means the host ignored `Range`,
 * and every later read would fail.
 */
async function probe(
  collectionUrl: string,
  stac: Stac,
  roles: string[],
  fetch: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<void> {
  const base = new URL(collectionUrl, globalThis.location?.href)
  const assets =
    typeof stac.assets === 'object' && stac.assets !== null
      ? Object.values(stac.assets as Record<string, { href?: unknown; roles?: unknown }>)
      : []
  const urls = new Set<string>()
  for (const asset of assets) {
    if (typeof asset?.href !== 'string' || !Array.isArray(asset.roles)) continue
    if (roles.some((role) => (asset.roles as unknown[]).includes(role))) {
      urls.add(new URL(asset.href, base).href)
    }
  }
  await Promise.all(
    [...urls].map((asset) =>
      guarded(asset, async () => {
        const response = await fetch(asset, { signal, headers: { Range: 'bytes=0-3' } })
        if (response.status === 200) {
          await response.body?.cancel()
          throw new Error('the server does not answer range requests')
        }
        if (response.status !== 206) throw new Error(`HTTP ${response.status}`)
        await response.body?.cancel()
      }),
    ),
  )
}
