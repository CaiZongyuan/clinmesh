/**
 * Strict FIFO sequential mutation queue for Core segmentation edits (`annotation.applyStroke`,
 * `annotation.applyContour`, `draft.undo`, `draft.redo`) so every mutation carries the exact
 * latest `expectedHead` revision without race conditions or `REVISION_CONFLICT`.
 */
export class SequentialMutationQueue {
  #tail: Promise<void> = Promise.resolve()
  #pendingCount = 0
  #disposed = false
  readonly #listeners = new Set<() => void>()

  get pendingCount(): number {
    return this.#pendingCount
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      listener()
    }
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.#disposed) {
      return Promise.reject(new Error('分割编辑队列已释放。'))
    }
    this.#pendingCount += 1
    this.#notify()

    const run = async (): Promise<T> => {
      if (this.#disposed) {
        throw new Error('分割编辑队列已取消。')
      }
      try {
        return await task()
      } finally {
        this.#pendingCount = Math.max(0, this.#pendingCount - 1)
        this.#notify()
      }
    }

    const resultPromise = this.#tail.then(run, run)
    this.#tail = resultPromise.then(() => undefined, () => undefined)
    return resultPromise
  }

  dispose(): void {
    this.#disposed = true
    this.#pendingCount = 0
    this.#listeners.clear()
  }
}
