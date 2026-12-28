/** How long `launchDebug` waits when the debug configuration has no `timeout`. */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;

/**
 * Extra wait after the configuration's own `timeout`. js-debug reports a failed
 * connection right after that moment, and its message beats our generic one.
 */
export const LAUNCH_TIMEOUT_GRACE_MS = 1_500;

/** How long `GET /state?wait=stopped` waits when the caller gives no `timeoutMs`. */
export const DEFAULT_STATE_WAIT_MS = 15_000;

/** Longest `timeoutMs` for `GET /state?wait=stopped`. MCP clients give up on a tool call after 60 seconds. */
export const MAX_STATE_WAIT_MS = 50_000;

/** How long to wait for a page to report its URL. An open `alert()` blocks the answer. */
export const PAGE_URL_TIMEOUT_MS = 1_000;

/** Longest variable value returned unless the caller asks for full values. */
export const MAX_VARIABLE_VALUE_LENGTH = 200;

/** Longest function signature returned unless the caller asks for full values. */
export const MAX_FUNCTION_SIGNATURE_LENGTH = 80;
