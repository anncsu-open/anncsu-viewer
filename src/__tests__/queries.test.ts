import { describe, it, expect } from 'vitest'
import { anncsuAddressesQuery } from '@/services/queries'

describe('SQL queries', () => {
  it('anncsuAddressesQuery selects addresses with name', () => {
    expect(anncsuAddressesQuery).toContain('FROM addresses')
    expect(anncsuAddressesQuery).toContain('ODONIMO')
    expect(anncsuAddressesQuery).toContain('CIVICO')
    expect(anncsuAddressesQuery).toContain('as name')
    expect(anncsuAddressesQuery).toContain('1 as count')
    expect(anncsuAddressesQuery).toContain('ST_AsGeoJSON(geometry) as geometry')
  })

  it('anncsuAddressesQuery includes a geometry and a count column', () => {
    expect(anncsuAddressesQuery.toLowerCase()).toContain('geometry')
    expect(anncsuAddressesQuery.toLowerCase()).toContain('count')
  })
})
