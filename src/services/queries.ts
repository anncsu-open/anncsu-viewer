export const anncsuAddressesQuery = `SELECT
  ST_AsGeoJSON(geometry) as geometry,
  ODONIMO || ' ' || COALESCE(CAST(CIVICO AS VARCHAR), '') || COALESCE(' ' || ESPONENTE, '') as name,
  1 as count
FROM addresses`
