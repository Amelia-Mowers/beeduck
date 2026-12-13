// Headers every page of the web app is served with, on either server. They
// tell the browser to run only our own scripts, to never show the app inside
// another site's frame, and to keep addresses to itself.
export const PAGE_HEADERS: Record<string, string> = {
  // 'wasm-unsafe-eval' lets the Tree-sitter grammars (WebAssembly) run; 'unsafe-inline' styles are CodeMirror's.
  'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};
/** Added when the site is served over HTTPS: browsers then refuse to use it over plain HTTP. */
export const HTTPS_ONLY: Record<string, string> = { 'strict-transport-security': 'max-age=31536000' };
