/**
 * The origin a browser sends for an address, or `undefined` for an address without a host, such as
 * `file:///C:/page.html`, because the browser then sends the same "null" as for any sandboxed page.
 *
 * `URL.origin` is not enough: for `chrome-extension://<id>` or `tauri://localhost` it also gives
 * "null", which matches no extension or app, but does match every sandboxed page.
 */
export function toOrigin(address: string): string | undefined {
  const url = URL.parse(address);
  return url === null || url.host === "" ? undefined : `${url.protocol}//${url.host}`.toLowerCase();
}
