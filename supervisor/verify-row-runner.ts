// v0.1.16 one verify-ledger model run in its own process (bundled to dist/verify-row-runner.mjs).
// `verify run` / `verify mutate` spawn it once for the baseline and once per planted mutant, so
// every run loads the model, its targets and everything they import (ESM, CommonJS, `?query`
// specifiers) fresh from disk, a mutant that never returns is killed by the parent's timeout, and
// the parent's memory never holds a mutant's module graph.
//
// argv[2]: the PropertyCheckOptions as JSON. stdout: the model's own output, then one line
// `<RUNNER_RESULT_MARK>{"result": PropertyCheckResult}` or `<RUNNER_RESULT_MARK>{"error": {code, message}}`.
import { checkPropertyModel } from './property-checker'
import type { PropertyCheckOptions } from './property-checker'
import { CswarmError, isEntryPoint, messageOf } from './support'

export const RUNNER_RESULT_MARK = '\u0000cswarm-verify-result\u0000'

async function main(): Promise<void> {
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
