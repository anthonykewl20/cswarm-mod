// v0.2 E10.10 (#201) · exclusive verify calibration. Every verify, red-check, proof and mutant run the
// supervisor starts (runDeterministicCommand, the workers' run_verify tool included) takes a SHARED hold
// on one process-wide gate; a verify calibration takes it EXCLUSIVELY. Once a calibration asks for the
// gate, no new run starts until it is done, and the calibration waits for the runs already going to
// drain, for at most a bounded time. When that wait runs out, the calibration goes ahead beside the
// runs still going and reports itself as loaded (their count), never as exclusive.
//
// Calibrations queue behind each other (the baseline store's lock already serialises a mission's). A
// run waiting on the gate stops waiting when its signal aborts (the runner then kills it at once).

/** What a calibration got: the gate to itself, or `overlapping` runs still going when its wait ran out. */
export type ExclusiveHold = { exclusive: boolean; overlapping: number }

export class VerifyRunGate {
  private running = 0
  /** Calibrations queued or holding the gate: while any is, no new run starts. */
  private writers = 0
  private writerTail: Promise<void> = Promise.resolve()
  private writersDone: (() => void)[] = []
  private drained: (() => void)[] = []

  /** Runs started through the gate and not yet finished. */
  get activeRuns(): number {
    return this.running
  }

  /** Calibrations queued or holding the gate. */
  get pendingCalibrations(): number {
    return this.writers
  }

  /** Runs `fn` as one verify or mutation run: it starts only while no calibration is queued or running. */
  async shared<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    while (this.writers > 0 && signal?.aborted !== true) await this.until(this.writersDone, signal)
    this.running += 1
    try {
      return await fn()
    } finally {
      this.running -= 1
      if (this.running === 0) wake(this.drained)
    }
  }

  /**
   * Runs `fn` with the gate to itself: new runs wait from this call on, and the runs already going get
   * `maxWaitMs` (counted once earlier calibrations are done) to finish. `fn` learns whether it got the
   * gate alone or how many runs outlived the wait (an abort ends the wait the same way).
   */
  async exclusive<T>(options: { maxWaitMs: number; signal?: AbortSignal }, fn: (hold: ExclusiveHold) => Promise<T>): Promise<T> {
    this.writers += 1
    const before = this.writerTail
    let release = (): void => undefined
    this.writerTail = new Promise<void>(resolve => {
      release = resolve
    })
    try {
      await before
      if (this.running > 0 && options.signal?.aborted !== true) {
        await this.until(this.drained, options.signal, options.maxWaitMs)
      }
      const overlapping = this.running
      return await fn({ exclusive: overlapping === 0, overlapping })
    } finally {
      this.writers -= 1
      release()
      if (this.writers === 0) wake(this.writersDone)
    }
  }

  /**
   * Resolves at the next wake of `list`, when `signal` aborts, or after `maxWaitMs` when given; whichever
   * comes first also drops the waiter from `list`, its abort listener and its timer.
   */
  private until(list: (() => void)[], signal?: AbortSignal, maxWaitMs?: number): Promise<void> {
    return new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        const at = list.indexOf(done)
        if (at >= 0) list.splice(at, 1)
        resolve()
      }
      list.push(done)
      signal?.addEventListener('abort', done, { once: true })
      if (maxWaitMs !== undefined) timer = setTimeout(done, Math.max(0, maxWaitMs))
    })
  }
}

function wake(list: (() => void)[]): void {
  for (const done of list.splice(0)) done()
}

/** The supervisor's one gate: every run and calibration of this process shares it (sibling load is machine-wide). */
export const VERIFY_RUN_GATE = new VerifyRunGate()
