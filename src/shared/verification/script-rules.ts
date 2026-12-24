/**
 * Bounds and syntax for board scripts. The main process's argument checks (verification/api.ts and
 * verification/script-config.ts) and the board editor (Board.tsx) both enforce these, so they share one definition of
 * each value. Each caller keeps its own checks and error messages.
 */

/** Most scripts on a board; also the most args one script may have. */
export const MAX_VERIFICATION_CHECKS = 100
export const MAX_VERIFICATION_TIMEOUT_SECONDS = 3600
/** Longest display-only suggested action on a preflight script. */
export const MAX_SUGGESTED_ACTION = 2000
export const MAX_CHECK_ID = 200
export const MAX_CHECK_NAME = 500
/** Longest command; also the longest cwd and each arg. */
export const MAX_COMMAND = 4096
export const MAX_ENV_ENTRIES = 100
export const MAX_ENV_KEY = 200
export const MAX_ENV_VALUE = 10_000
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Git variables a script may not set: they would point its git commands at another repository. */
export const FORBIDDEN_GIT_ENV = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])
