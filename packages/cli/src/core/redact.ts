/**
 * Hide credentials embedded in URLs (`https://user:token@host/...`) before text
 * is shown or logged. The original URL is still what gets passed to git; this
 * is only for messages, spinners and JSON output.
 */
export function redactUrls(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}
