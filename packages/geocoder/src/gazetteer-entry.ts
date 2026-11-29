// The `./gazetteer` entry point: comuni search on its own. It must import
// nothing from the address code, so a consumer of comuni alone does not load it.

export { openGazetteer, FULL_LOAD_BYTES } from './gazetteer.js'
export type { Bbox, Gazetteer, GazetteerOptions, Place, SearchOptions } from './gazetteer.js'
export { compareRank } from './rank.js'
export type { MatchClass, Rank, RankKey } from './rank.js'
