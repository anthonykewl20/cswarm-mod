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

/** W1-B: the per-tree verify lock and the interrupted-mutant backups `verify run`/`mutate` keep in the repo root. */
export const VERIFY_LOCK_FILE = '.cswarm-verify.lock'
export const MUTANT_BACKUP_FILE = '.cswarm-mutant-backup'
const VERIFY_SCRATCH = /^(?:\.cswarm-verify\.lock|\.cswarm-mutant-backup(?:\.\d+)?)$/

/** Is `path` (repo-relative) the verify lock or a mutant backup? Never code: agent-lint, verify cover and git all skip it. */
export function isVerifyScratchPath(path: string): boolean {
  return VERIFY_SCRATCH.test(path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, ''))
}
