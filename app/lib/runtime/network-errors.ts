/*
 * Errors that come from a download failing inside the preview (npm could not fetch a package), not
 * from the app's code. Asking the AI to "fix the code" for these cannot help: it retried the same
 * install, deleted the lock file, guessed at package names, and used up both auto-fix attempts
 * (seen 2026-12-16 when codeload.github.com stopped answering inside the WebContainer).
 */
const NETWORK_ERROR_PATTERNS = [
  /\bE(?:CONNRESET|CONNREFUSED|TIMEDOUT|NOTFOUND|AI_AGAIN|NETUNREACH|HOSTUNREACH)\b/,
  /\bsocket hang up\b/i,
  /npm (?:error|ERR!) network\b/,
  /\bnetwork request to \S+ failed\b/i,
];

export function isNetworkError(text: string): boolean {
  return NETWORK_ERROR_PATTERNS.some(pattern => pattern.test(text));
}
