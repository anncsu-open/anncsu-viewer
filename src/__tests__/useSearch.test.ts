import { describe, expect, it } from 'vitest'
import { UserFacingError } from '@/services/geocoder'
import { useSearch } from '@/composables/useSearch'

interface Call {
  text: string
  signal: AbortSignal
  resolve: (value: string[]) => void
  reject: (reason: unknown) => void
}

function setup() {
  const calls: Call[] = []
  const run = (text: string, signal: AbortSignal) =>
    new Promise<string[]>((resolve, reject) => {
      calls.push({ text, signal, resolve, reject })
    })
  return { calls, ...useSearch(run) }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError')
}

describe('useSearch', () => {
  it('starts the call synchronously and sets loading', () => {
    const s = setup()
    s.search('vac')
    expect(s.calls).toHaveLength(1)
    expect(s.calls[0].text).toBe('vac')
    expect(s.loading.value).toBe(true)
  })

  it('sets results and clears loading when the current call resolves', async () => {
    const s = setup()
    s.search('vac')
    s.calls[0].resolve(['a'])
    await flush()
    expect(s.results.value).toEqual(['a'])
    expect(s.loading.value).toBe(false)
    expect(s.error.value).toBeNull()
  })

  it('aborts the previous signal before search returns', () => {
    const s = setup()
    s.search('v')
    s.search('va')
    expect(s.calls[0].signal.aborted).toBe(true)
    expect(s.calls[1].signal.aborted).toBe(false)
    expect(s.calls).toHaveLength(2)
  })

  it('keeps only the newer results when the older call resolves last', async () => {
    const s = setup()
    s.search('v')
    s.search('va')
    s.calls[1].resolve(['new'])
    await flush()
    s.calls[0].resolve(['old'])
    await flush()
    expect(s.results.value).toEqual(['new'])
    expect(s.loading.value).toBe(false)
  })

  it('keeps loading while only a superseded call settles', async () => {
    const s = setup()
    s.search('v')
    s.search('va')
    s.calls[0].resolve(['old'])
    await flush()
    expect(s.results.value).toEqual([])
    expect(s.loading.value).toBe(true)
  })

  it('does not report an AbortError', async () => {
    const s = setup()
    s.search('v')
    s.search('va')
    s.calls[0].reject(abortError())
    await flush()
    expect(s.error.value).toBeNull()
    expect(s.loading.value).toBe(true)
  })

  it('does not report an AbortError from the current call', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].reject(abortError())
    await flush()
    expect(s.error.value).toBeNull()
    expect(s.loading.value).toBe(false)
  })

  it('does not report the signal reason as an error', async () => {
    const s = setup()
    s.search('v')
    const reason = new Error('custom reason')
    s.calls[0].reject(reason)
    s.cancel()
    await flush()
    expect(s.error.value).toBeNull()
  })

  it('sets a generic Italian message for a network or 404 error', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].reject(new Error('HTTP 404 for gazetteer/collection.json'))
    await flush()
    expect(s.error.value).toBe('Ricerca non disponibile: dati non raggiungibili')
    expect(s.loading.value).toBe(false)
  })

  it('shows the message of a UserFacingError as it is', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].reject(new UserFacingError("L'indice degli indirizzi non contiene comuni"))
    await flush()
    expect(s.error.value).toBe("L'indice degli indirizzi non contiene comuni")
  })

  it('shows the generic message for a plain Error that looks like a service message', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].reject(new Error("L'indice degli indirizzi non contiene comuni"))
    await flush()
    expect(s.error.value).toBe('Ricerca non disponibile: dati non raggiungibili')
  })

  it('clears a previous error when a new search starts', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].reject(new Error('boom'))
    await flush()
    s.search('va')
    expect(s.error.value).toBeNull()
  })

  it('cancel aborts the call, clears loading and keeps results', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].resolve(['a'])
    await flush()
    s.search('va')
    s.cancel()
    expect(s.calls[1].signal.aborted).toBe(true)
    expect(s.loading.value).toBe(false)
    s.calls[1].resolve(['late'])
    await flush()
    expect(s.results.value).toEqual(['a'])
  })

  it('empty text aborts the previous call and clears results without running', async () => {
    const s = setup()
    s.search('v')
    s.calls[0].resolve(['a'])
    await flush()
    s.search('va')
    s.search('')
    expect(s.calls).toHaveLength(2)
    expect(s.calls[1].signal.aborted).toBe(true)
    expect(s.results.value).toEqual([])
    expect(s.loading.value).toBe(false)
    s.calls[1].resolve(['late'])
    await flush()
    expect(s.results.value).toEqual([])
  })
})
