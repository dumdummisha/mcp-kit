export interface ILoadOnce<TValue> {
  // Starts the load on the first call; later calls, concurrent ones included, share it.
  readonly load: () => Promise<TValue>
  // The attempt kept or in flight, for a dispose that waits on it; null before the first load and after a reset.
  readonly current: Promise<TValue> | null
  // Forgets the kept attempt, so the next load starts again.
  readonly reset: () => void
}

// One load shared by every caller, the shape of setup a server does after it starts serving. A failed attempt is not
// kept, so the next call tries again; a failure that arrives after a reset leaves the attempt that replaced it alone.
export const loadOnce = <TValue>(load: () => Promise<TValue>): ILoadOnce<TValue> => {
  let loading: Promise<TValue> | null = null

  return {
    load: () => {
      if (loading === null) {
        const attempt: Promise<TValue> = load().catch((error: unknown) => {
          if (loading === attempt) {
            loading = null
          }

          throw error
        })

        loading = attempt
      }

      return loading
    },
    get current() {
      return loading
    },
    reset: () => {
      loading = null
    },
  }
}
