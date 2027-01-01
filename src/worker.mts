// The code this site runs: markdown for the homepage, the MCP, A2A and OAuth
// endpoints, a real 404 for /404, and a CSP nonce on the HTML pages.
//
// `assets.run_worker_first` in wrangler.jsonc sends only those paths here, as
// exact matches. The asset router serves everything else, unbilled.
//
// This is .mts because package.json has to say "type": "commonjs" for the
// .github validators, and Node would read a .ts file as CommonJS. Nothing here
// imports a `cloudflare:` module, so the tests can run it under Node.

import { handleA2a } from './a2a.mts';
import { handleMcp } from './mcp.mts';
import { handleOAuth } from './oauth.mts';

const MARKDOWN_MEDIA_TYPE = 'text/markdown';

/** The markdown version of the homepage, served from `/` on request. */
const MARKDOWN_ASSET = '/index.md';

/**
 * The not-found page under its own name. The asset router serves 404.html here
 * with a 200, because `not_found_handling` covers only paths that match nothing.
 * `/404.html` and `/404/` redirect here.
 */
const NOT_FOUND_PATH = '/404';

/**
 * The Cache-Control of every markdown response on `/`.
 *
 * `/` must never be cached. Cloudflare's cache ignores `Vary: Accept`, so one
 * stored copy would go to every client, and a browser could get the markdown.
 * It is set in code because the markdown response starts from the headers of
 * `/index.md`, and a TTL added there in `_headers` would end up on `/`.
 */
const UNCACHEABLE = 'public, max-age=0, must-revalidate';

/** `new Response()` throws if one of these statuses comes with a body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Request headers passed on when fetching the markdown. The client's `ETag`
 * came from `/index.md`, so without these it could never get a 304. Others,
 * such as `Range`, were written for a different document and are dropped.
 */
const CONDITIONAL_HEADERS = ['if-none-match', 'if-modified-since'];

/** One entry of a parsed `Accept` header. */
interface AcceptEntry {
  /** Media type or wildcard, lower-cased. */
  type: string;
  /** Its q-value; 1 when the header does not give one. */
  quality: number;
}

/**
 * Parses `Accept` into media types and q-values. Other parameters are ignored,
 * and a malformed q counts as 1, so a client bug does not break the page.
 */
function parseAccept(header: string): AcceptEntry[] {
  const entries: AcceptEntry[] = [];
  for (const part of header.split(',')) {
    const [rawType, ...parameters] = part.split(';');
    const type = rawType.trim().toLowerCase();
    if (type === '') continue;
    let quality = 1;
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(parameter);
      if (match) {
        const parsed = Number.parseFloat(match[1]);
        quality = Number.isFinite(parsed) ? parsed : 1;
      }
    }
    entries.push({ type, quality });
  }
  return entries;
}

/**
 * The q-value the header gives `type` by name: 0 if it is not named, `null` if
 * it is named more than once with different values. RFC 9110 does not say which
 * one wins, so the caller falls back to HTML.
 */
function exactQuality(entries: readonly AcceptEntry[], type: string): number | null {
  const named = entries.filter((entry) => entry.type === type);
  if (named.length === 0) return 0;
  const [{ quality }] = named;
  return named.every((entry) => entry.quality === quality) ? quality : null;
}

/**
 * The q-value of `type`, counting the `text/*` and catch-all wildcards. `null`
 * if any of the three is ambiguous.
 */
function effectiveQuality(entries: readonly AcceptEntry[], type: string): number | null {
  const group = `${type.split('/')[0]}/*`;
  const qualities = [
    exactQuality(entries, type),
    exactQuality(entries, group),
    exactQuality(entries, '*/*'),
  ];
  // Math.max would read null as 0 and make markdown easier to select.
  if (qualities.includes(null)) return null;
  // TypeScript does not narrow on `includes`, hence the cast.
  return Math.max(...(qualities as number[]));
}

/**
 * Whether the request asked for markdown. It has to name `text/markdown`, with
 * a q-value above 0 and at least as high as HTML's. Wildcards do not count:
 * browsers, curl and crawlers all send one, and they must keep getting HTML.
 */
export function wantsMarkdown(accept: string | null | undefined): boolean {
  if (!accept) return false;
  const entries = parseAccept(accept);
  const markdown = exactQuality(entries, MARKDOWN_MEDIA_TYPE);
  const html = effectiveQuality(entries, 'text/html');
  if (markdown === null || html === null) return false;
  if (markdown <= 0) return false;
  return markdown >= html;
}

/**
 * Adds `Accept` to a `Vary` value. `*` is left alone, because it already rules
 * out any reuse.
 */
export function varyWithAccept(existing: string | null | undefined): string {
  if (!existing || existing.trim() === '') return 'Accept';
  const fields = existing.split(',').map((field) => field.trim());
  if (fields.some((field) => field === '*')) return existing;
  if (fields.some((field) => field.toLowerCase() === 'accept')) return existing;
  return `${existing}, Accept`;
}

const CSP = 'content-security-policy';

/**
 * Adds a new nonce to `script-src` on an HTML response. Changes `headers` in
 * place, and leaves them alone if they are not for HTML or have no `script-src`.
 *
 * Cloudflare's bot detection injects an inline script that differs on every
 * request, so no hash can match it. Cloudflare copies the nonce from the CSP
 * response header onto that script. The site's own inline scripts use hashes.
 *
 * The nonce must be random and new each time. In `_headers` it would be the same
 * for everyone, and an injected script could use it. `public` becomes `private`
 * so that a shared cache does not give one visitor's nonce to the next.
 */
export function addScriptNonce(headers: Headers): void {
  const policy = headers.get(CSP);
  if (!policy || !headers.get('content-type')?.startsWith('text/html')) return;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  headers.set(CSP, policy.split(';')
    .map((directive) => (directive.trim().split(/\s+/)[0] === 'script-src' ? `${directive} 'nonce-${nonce}'` : directive))
    .join(';'));
  const caching = headers.get('cache-control');
  if (caching) headers.set('cache-control', caching.replace(/\bpublic\b/i, 'private'));
}

/**
 * `assets.binding` from wrangler.jsonc. Declared by hand because
 * `@cloudflare/workers-types` conflicts with `@types/node`, which the tests need.
 */
interface Env {
  ASSETS: { fetch: (input: Request | URL | string) => Promise<Response> };
}

/** Serves the not-found page with status 404. */
async function notFoundPage(request: Request, env: Env): Promise<Response> {
  // Other methods get the asset router's own answer, a 405.
  if (request.method !== 'GET' && request.method !== 'HEAD') return env.ASSETS.fetch(request);
  // The client's conditional headers are left out. A 304 here would say that
  // its copy of this URL is good.
  const page = await env.ASSETS.fetch(new Request(request.url, { method: request.method }));
  // A redirect or an error goes back unchanged.
  if (page.status !== 200) return page;
  const headers = new Headers(page.headers);
  addScriptNonce(headers);
  return new Response(request.method === 'HEAD' ? null : page.body, { status: 404, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/mcp') return handleMcp(request, env);
    // Null means the request is for another path. The same goes for handleOAuth.
    const a2a = await handleA2a(request, env);
    if (a2a) return a2a;
    const refusal = handleOAuth(request);
    if (refusal) return refusal;
    if (url.pathname === NOT_FOUND_PATH) return notFoundPage(request, env);
    // `/index.html` redirects to `/` before it gets here.
    const negotiable = (request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/';

    if (negotiable && wantsMarkdown(request.headers.get('accept'))) {
      const subrequestHeaders = new Headers({ accept: '*/*' });
      for (const name of CONDITIONAL_HEADERS) {
        const value = request.headers.get(name);
        if (value !== null) subrequestHeaders.set(name, value);
      }
      const markdown = await env.ASSETS.fetch(new Request(new URL(MARKDOWN_ASSET, url), {
        method: request.method,
        headers: subrequestHeaders,
      }));
      // If the markdown is missing or broken, send the HTML page instead.
      // A 304 is fine too, but `ok` covers only 200 to 299.
      if (markdown.ok || markdown.status === 304) {
        const headers = new Headers(markdown.headers);
        headers.set('content-type', `${MARKDOWN_MEDIA_TYPE}; charset=utf-8`);
        headers.set('vary', varyWithAccept(headers.get('vary')));
        headers.set('x-content-type-options', 'nosniff');
        headers.set('cache-control', UNCACHEABLE);
        return new Response(NULL_BODY_STATUSES.has(markdown.status) ? null : markdown.body, {
          status: markdown.status,
          statusText: markdown.statusText,
          headers,
        });
      }
    }

    // No conditional headers, so the page is never a 304. A 304 would update the
    // stored CSP header, and its new nonce would not match the one in the page.
    const pageHeaders = new Headers(request.headers);
    for (const name of CONDITIONAL_HEADERS) pageHeaders.delete(name);
    const response = await env.ASSETS.fetch(new Request(request, { headers: pageHeaders }));
    if (NULL_BODY_STATUSES.has(response.status)) return response;
    const headers = new Headers(response.headers);
    // `/api/` is here only for the nonce. It has no markdown version.
    if (url.pathname === '/') headers.set('vary', varyWithAccept(headers.get('vary')));
    addScriptNonce(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
