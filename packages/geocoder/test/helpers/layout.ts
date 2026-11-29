// Tells what part of a Parquet file a range request read: data pages, the
// page index or the footer. The tests use it to check that a street read
// after the page index is in memory fetches data pages and nothing else.

import { parquetMetadata, readOffsetIndex, type FileMetaData } from 'hyparquet'
import type { RequestRecord } from './fileFetch'

export type Region = 'pages' | 'page index' | 'footer' | 'other'

export interface FileLayout {
  metadata: FileMetaData
  /**
   * Where the bytes `[start, end)` lie. 'pages' means inside the column
   * chunks, starting and ending on a page boundary taken from the offset
   * index (a dictionary page counts as a page); 'page index' means inside the
   * span of the column indexes and offset indexes, which pyarrow writes one
   * after the other between the column chunks and the footer.
   */
  regionOf(start: number, end: number): Region
  /** The region of a logged request, by its Range header; 'other' without one. */
  regionOfRequest(record: RequestRecord): Region
}

export function fileLayout(bytes: Uint8Array<ArrayBuffer>): FileLayout {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const metadata = parquetMetadata(buffer)
  const starts = new Set<number>()
  const ends = new Set<number>()
  const spans = { pages: span(), 'page index': span() }
  for (const group of metadata.row_groups) {
    for (const chunk of group.columns) {
      const meta = chunk.meta_data!
      const start = Number(meta.dictionary_page_offset || meta.data_page_offset)
      const end = start + Number(meta.total_compressed_size)
      spans.pages.add(start, end)
      starts.add(start)
      ends.add(end)
      if (chunk.column_index_offset !== undefined && chunk.column_index_length) {
        const at = Number(chunk.column_index_offset)
        spans['page index'].add(at, at + chunk.column_index_length)
      }
      if (chunk.offset_index_offset !== undefined && chunk.offset_index_length) {
        const at = Number(chunk.offset_index_offset)
        spans['page index'].add(at, at + chunk.offset_index_length)
        const view = new DataView(buffer, at, chunk.offset_index_length)
        for (const page of readOffsetIndex({ view, offset: 0 }).page_locations) {
          // The dictionary page ends where the first data page starts.
          starts.add(Number(page.offset))
          ends.add(Number(page.offset))
          ends.add(Number(page.offset) + page.compressed_page_size)
        }
      }
    }
  }
  const footerLength = new DataView(buffer).getUint32(bytes.byteLength - 8, true)
  const footerStart = bytes.byteLength - 8 - footerLength

  const regionOf = (start: number, end: number): Region => {
    if (spans.pages.holds(start, end)) return starts.has(start) && ends.has(end) ? 'pages' : 'other'
    if (spans['page index'].holds(start, end)) return 'page index'
    if (start >= footerStart) return 'footer'
    return 'other'
  }

  return {
    metadata,
    regionOf,
    regionOfRequest(record) {
      const range = /^bytes=(\d+)-(\d+)$/.exec(record.range ?? '')
      if (range) return regionOf(Number(range[1]), Number(range[2]) + 1)
      // A suffix range reads the end of the file.
      return /^bytes=-\d+$/.test(record.range ?? '') ? 'footer' : 'other'
    },
  }
}

/** The smallest range holding every range added. */
function span() {
  let low = Infinity
  let high = -Infinity
  return {
    add(start: number, end: number) {
      low = Math.min(low, start)
      high = Math.max(high, end)
    },
    holds: (start: number, end: number) => low <= start && end <= high,
  }
}
