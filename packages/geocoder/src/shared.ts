// A read that several calls wait for at once. An autocomplete aborts the
// search of each keystroke when the next one starts, and the next one usually
// needs the same footer or row group, so the read must outlive the call that
// started it.

/**
 * Runs `start` once, with a signal of its own, for every caller that joins.
 * A caller that aborts rejects at once with its own AbortError and gets
 * nothing, while the read goes on for the others and fills the cache. The
 * read's signal is aborted once every caller has aborted and no new one has
 * joined by the next task: the keystroke that aborts the previous one and
 * starts the same search finds the read still running.
 */
export class SharedRead<T> {
  readonly promise: Promise<T>
  readonly #controller = new AbortController()
  #waiting = 0
  #settled = false

  constructor(start: (signal: AbortSignal) => Promise<T>) {
    this.promise = start(this.#controller.signal)
    const settle = () => {
      this.#settled = true
    }
    this.promise.then(settle, settle)
  }

  /** False once the read was given up because every caller aborted. */
  get joinable(): boolean {
    return !this.#controller.signal.aborted
  }

  /** The result of the read, or the AbortError of `signal` as soon as it aborts. */
  join(signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    this.#waiting++
    // A caller that cannot abort keeps the read going until it ends.
    if (!signal) return this.promise
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        reject(signal.reason)
        if (--this.#waiting === 0) setTimeout(() => this.#giveUpIfUnwanted(), 0)
      }
      signal.addEventListener('abort', leave, { once: true })
      this.promise.then(
        (value) => {
          signal.removeEventListener('abort', leave)
          resolve(value)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', leave)
          reject(error)
        },
      )
    })
  }

  #giveUpIfUnwanted(): void {
    if (this.#waiting === 0 && !this.#settled) this.#controller.abort()
  }
}

/**
 * The read in `reads` under `key`, joined with `signal`, or a new one started
 * with `start` when there is none or the one there was given up. The entry
 * is removed once its read ends.
 */
export function joinOrStart<K, T>(
  reads: Map<K, SharedRead<T>>,
  key: K,
  start: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  let read = reads.get(key)
  if (!read?.joinable) {
    const started = new SharedRead(start)
    const done = () => {
      if (reads.get(key) === started) reads.delete(key)
    }
    started.promise.then(done, done)
    reads.set(key, started)
    read = started
  }
  return read.join(signal)
}
