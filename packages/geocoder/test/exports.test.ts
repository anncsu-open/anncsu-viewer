import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = resolve(root, 'dist')

/** Runs a snippet as an ES module in plain Node, outside Vite. */
function runInNode(code: string): string {
  return execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: root,
    encoding: 'utf8',
  })
}

/** Every file the entry file reaches through relative imports and re-exports. */
function importGraph(entry: string): Set<string> {
  const seen = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const source = readFileSync(resolve(dist, file), 'utf8')
    for (const match of source.matchAll(/(?:from|import)\s*['"](\.[^'"]+)['"]/g)) {
      visit(match[1].replace(/^\.\//, ''))
    }
  }
  visit(entry)
  return seen
}

describe('built package', () => {
  beforeAll(() => {
    execFileSync('npx', ['tsc', '-p', 'tsconfig.json'], { cwd: root, stdio: 'pipe' })
  }, 120_000)

  it('loads the gazetteer entry in plain Node and exposes openGazetteer', () => {
    const url = pathToFileURL(resolve(dist, 'gazetteer-entry.js')).href
    const out = runInNode(
      `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).sort().join(','))`,
    )
    expect(out.trim().split(',')).toContain('openGazetteer')
  })

  it('loads the addresses entry in plain Node and exposes openAddresses', () => {
    const url = pathToFileURL(resolve(dist, 'addresses-entry.js')).href
    const out = runInNode(
      `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).sort().join(','))`,
    )
    expect(out.trim().split(',')).toContain('openAddresses')
  })

  it('exposes createGeocoder from the main entry', () => {
    const url = pathToFileURL(resolve(dist, 'index.js')).href
    const out = runInNode(
      `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).sort().join(','))`,
    )
    expect(out.trim().split(',')).toEqual(
      expect.arrayContaining(['createGeocoder', 'openGazetteer', 'openAddresses']),
    )
  })

  it('does not export the internal readers from any entry', () => {
    for (const entry of ['index.js', 'gazetteer-entry.js', 'addresses-entry.js']) {
      const url = pathToFileURL(resolve(dist, entry)).href
      const out = runInNode(
        `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).join(','))`,
      )
      expect(out.trim().split(',')).not.toContain('openIndex')
      expect(out.trim().split(',')).not.toContain('openParquetAsset')
    }
  })

  it('keeps the address code out of the gazetteer entry graph', () => {
    const graph = importGraph('gazetteer-entry.js')
    expect(graph).toContain('gazetteer.js')
    expect(graph).not.toContain('addresses.js')
    expect(graph).not.toContain('addresses-entry.js')
  })

  it('keeps the gazetteer code out of the addresses entry graph', () => {
    const graph = importGraph('addresses-entry.js')
    expect(graph).toContain('addresses.js')
    expect(graph).not.toContain('gazetteer.js')
    expect(graph).not.toContain('gazetteer-entry.js')
  })

  it('points the package exports at the entry files', () => {
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    expect(pkg.exports['.'].default).toBe('./dist/index.js')
    expect(pkg.exports['./gazetteer'].default).toBe('./dist/gazetteer-entry.js')
    expect(pkg.exports['./gazetteer'].types).toBe('./dist/gazetteer-entry.d.ts')
    expect(pkg.exports['./addresses'].default).toBe('./dist/addresses-entry.js')
    expect(pkg.exports['./addresses'].types).toBe('./dist/addresses-entry.d.ts')
  })

  it('resolves the subpath exports through the workspace link', () => {
    const repo = resolve(root, '../..')
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const g = await import('@anncsu-open/geocoder/gazetteer'); const a = await import('@anncsu-open/geocoder/addresses'); console.log(typeof g.openGazetteer, typeof a.openAddresses)`,
      ],
      { cwd: repo, encoding: 'utf8' },
    )
    expect(out.trim()).toBe('function function')
  })
})
