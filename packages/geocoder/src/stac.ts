// Reads the STAC Collection of a geocoding index and describes its Parquet
// assets in the terms the reader needs: where the file is, how large it is,
// and how long its footer is.

export interface StacAsset {
  href: string
  type?: string
  roles?: string[]
  [field: string]: unknown
}

export interface StacCollection {
  type: string
  id: string
  assets: Record<string, StacAsset>
  [field: string]: unknown
}

/** A Parquet asset of a collection, with its href resolved and its index fields read. */
export interface IndexAsset {
  /** The asset's key in the collection, `streets` or `index` for example. */
  key: string
  /** The href resolved against the collection URL. */
  url: string
  roles: string[]
  /** `file:size`. Every range response is checked against it. */
  size?: number
  /** `file:checksum`, a multihash. */
  checksum?: string
  /** `table:row_count`. */
  rowCount?: number
  /** `gazetteer:row_groups` or `address_index:row_groups`. */
  rowGroups?: number
  /** `gazetteer:row_group_rows` or `address_index:row_group_rows`. */
  rowGroupRows?: number
  /**
   * `gazetteer:footer_metadata_bytes` or `address_index:footer_metadata_bytes`:
   * with it the footer is read in one request of exactly this many bytes plus 8.
   */
  footerBytes?: number
  /** The asset as the collection has it. */
  stac: StacAsset
}

export interface Collection {
  /** The URL the collection was read from. */
  url: string
  stac: StacCollection
  /** The assets whose roles include `role`, in the collection's order; every asset without one. */
  assets(role?: string): IndexAsset[]
}

export interface LoadOptions {
  signal?: AbortSignal
  /**
   * Ask the browser to revalidate its cached copy. Used when the files have
   * changed, since the cached collection would point at the old ones.
   */
  reload?: boolean
}

// The extensions that describe the row groups and the footer of an asset.
const PREFIXES = ['gazetteer', 'address_index']

/** Fetches a STAC Collection and resolves its assets against `url`. */
export async function loadCollection(
  url: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  { signal, reload = false }: LoadOptions = {},
): Promise<Collection> {
  const response = await fetch(url, reload ? { signal, cache: 'no-cache' } : { signal })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  const stac = (await response.json()) as StacCollection
  if (typeof stac?.assets !== 'object' || stac.assets === null) {
    throw new Error(`${url}: not a STAC Collection with assets`)
  }
  // A relative collection URL resolves against the page, where there is one.
  const base = new URL(url, globalThis.location?.href)
  const assets = Object.entries(stac.assets).map(([key, asset]) => describe(key, asset, base))
  return {
    url,
    stac,
    assets: (role) => (role === undefined ? assets : assets.filter((a) => a.roles.includes(role))),
  }
}

function describe(key: string, asset: StacAsset, base: URL): IndexAsset {
  const field = (name: string) => {
    for (const prefix of PREFIXES) {
      const value = asset[`${prefix}:${name}`]
      if (typeof value === 'number') return value
    }
    return undefined
  }
  const number = (name: string) =>
    typeof asset[name] === 'number' ? (asset[name] as number) : undefined
  return {
    key,
    url: new URL(asset.href, base).href,
    roles: Array.isArray(asset.roles) ? asset.roles : [],
    size: number('file:size'),
    checksum: typeof asset['file:checksum'] === 'string' ? asset['file:checksum'] : undefined,
    rowCount: number('table:row_count'),
    rowGroups: field('row_groups'),
    rowGroupRows: field('row_group_rows'),
    footerBytes: field('footer_metadata_bytes'),
    stac: asset,
  }
}
