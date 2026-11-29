import { ref, type Ref } from 'vue'

import { UserFacingError } from '@/services/geocoder'

export const SEARCH_UNAVAILABLE = 'Ricerca non disponibile: dati non raggiungibili'

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (error === signal.reason) return signal.aborted
  return error instanceof Error && error.name === 'AbortError'
}

// Only UserFacingError carries text meant for the user. Anything else (fetch
// failures, 404s, library errors) is technical and gets the generic message.
function messageFor(error: unknown): string {
  if (error instanceof UserFacingError) {
    return error.message
  }
  return SEARCH_UNAVAILABLE
}

export interface UseSearch<T> {
  results: Ref<T[]>
  loading: Ref<boolean>
  error: Ref<string | null>
  search(text: string): void
  cancel(): void
}

/**
 * Runs one search at a time. Each call aborts the previous one and starts the
 * new one in the same synchronous step: the geocoder gives up a shared read one
 * task after its last caller aborts, so a debounce or an await between the two
 * would drop reads the new call still needs.
 */
export function useSearch<T>(
  run: (text: string, signal: AbortSignal) => Promise<T[]>,
): UseSearch<T> {
  const results = ref<T[]>([]) as Ref<T[]>
  const loading = ref(false)
  const error = ref<string | null>(null)
  let current: AbortController | undefined

  function abortCurrent() {
    current?.abort()
    current = undefined
  }

  function search(text: string) {
    abortCurrent()
    error.value = null
    if (text === '') {
      results.value = []
      loading.value = false
      return
    }
    const controller = new AbortController()
    current = controller
    loading.value = true
    // A call that is no longer current drops its outcome, so a slow older
    // answer never replaces a newer one.
    run(text, controller.signal).then(
      (found) => {
        if (current !== controller) return
        results.value = found
        loading.value = false
      },
      (e: unknown) => {
        if (current !== controller) return
        loading.value = false
        if (!isAbort(e, controller.signal)) error.value = messageFor(e)
      },
    )
  }

  function cancel() {
    abortCurrent()
    loading.value = false
  }

  return { results, loading, error, search, cancel }
}
