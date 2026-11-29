// Types the gazetteer and the address index share. Each entry point re-exports
// them from here, so a module that re-exports both entries sees one declaration.

/** `[xmin, ymin, xmax, ymax]` in degrees. */
export type Bbox = [number, number, number, number]
