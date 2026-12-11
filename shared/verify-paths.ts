// v0.1.16 verify ledger paths (pure, no Node imports): the git-tracked `verify/ledger.tsv` and the
// block / seam models under `verify/models/`. While verification is on, a worker may write these
// besides its edit targets; nothing else under verify/ is ever an implicit output.

export const VERIFY_LEDGER_PATH = 'verify/ledger.tsv'
export const VERIFY_MODELS_DIR = 'verify/models'
/** `verify/models/<name>.model.mjs`: lower-case kebab / dotted name, no sub-directory. */
export const VERIFY_MODEL_FILE = /^verify\/models\/[a-z0-9][a-z0-9._-]{0,63}\.model\.mjs$/

/** Is `path` (repo-relative, `/`-separated) the verify ledger or a verify model file? */
export function isVerifyOutputPath(path: string): boolean {
  return path === VERIFY_LEDGER_PATH || (VERIFY_MODEL_FILE.test(path) && !path.split('/').some(part => part === '..' || part === '.'))
}
