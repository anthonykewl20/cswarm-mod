// v0.1.16 one verify-ledger model run in its own process (bundled to dist/verify-row-runner.mjs).
// `verify run` / `verify mutate` spawn it once for the baseline and once per planted mutant, so
// every run loads the model, its targets and everything they import (ESM, CommonJS, `?query`
// specifiers) fresh from disk, a mutant that never returns is killed by the parent's timeout, and
// the parent's memory never holds a mutant's module graph.
//
// argv[2]: the PropertyCheckOptions as JSON. argv[3] (W1-B r4, set by runModelProcess, which spawns
// it as its own process-group leader): a watchdog deadline in ms; past it the runner SIGKILLs its
// own group even if its parent is gone, and at exit it kills its group (grandchildren). stdout: the model's own output, then one line
// `<RUNNER_RESULT_MARK>{"result": PropertyCheckResult}` or `<RUNNER_RESULT_MARK>{"error": {code, message}}`.
import { Worker } from 'node:worker_threads'

import { checkPropertyModel } from './property-checker'
import type { PropertyCheckOptions } from './property-checker'
import { CswarmError, isEntryPoint, messageOf } from './support'

export const RUNNER_RESULT_MARK = '\u0000cswarm-verify-result\u0000'

/** A worker thread's timer fires even while a looping mutant blocks this thread's event loop. */
const WATCHDOG = `const { workerData } = require('node:worker_threads')
setTimeout(() => {
  try { process.kill(-workerData.pid, 'SIGKILL') } catch {}
  try { process.kill(workerData.pid, 'SIGKILL') } catch {}
}, workerData.ms)`

async function main(): Promise<void> {
  const deadline = Number(process.argv[3])
  if (Number.isFinite(deadline) && deadline > 0) {
    new Worker(WATCHDOG, { eval: true, workerData: { pid: process.pid, ms: deadline } }).unref()
    process.on('exit', () => {
      try {
        process.kill(-process.pid, 'SIGKILL')
      } catch {
        // No group of our own.
      }
    })
  }
  let payload: unknown
  try {
    const options = JSON.parse(process.argv[2] ?? '') as PropertyCheckOptions
    payload = { result: await checkPropertyModel(options) }
  } catch (error) {
    payload = { error: { code: error instanceof CswarmError ? error.code : 'MODEL_ERROR', message: messageOf(error).slice(0, 2_000) } }
  }
  // Exit as soon as the line is flushed: a timer or socket the model left open must not keep the run alive.
  process.stdout.write(`\n${RUNNER_RESULT_MARK}${JSON.stringify(payload)}\n`, () => process.exit(0))
}

if (isEntryPoint(import.meta.url, ['verify-row-runner'])) await main()
