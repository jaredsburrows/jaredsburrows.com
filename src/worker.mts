// Markdown content negotiation for the homepage, the front door for the MCP
// server in mcp.mts, the A2A endpoint in a2a.mts and the two OAuth endpoints
// in oauth.mts, and the status of the not-found page when it is asked for by
// name, and a fresh CSP nonce on the HTML pages — the seven paths this site runs
// code on.
//
// `assets.run_worker_first` in wrangler.jsonc scopes it to those seven: every
// other path (CSS, JS, images, /index.md itself, /api/*.json, the card at
// /mcp/server-card, /oauth/jwks.json, and the 404 page as served for a path
// that does not exist) is served by Cloudflare's asset router without ever
// invoking this script, which is both faster and unbilled. Every pattern is an
// exact match — "/mcp" does not capture "/mcp/server-card". On `/` the script
// asks one question — did the client name `text/markdown` in `Accept`? — and
// answers it with either the hand-written markdown twin or the ordinary HTML
// page. On `/mcp` it hands the request to mcp.mts, on `/oauth/authorize` and
// `/oauth/token` to oauth.mts, on `/404` it puts a 404 on the page the asset
// router would have served with a 200, and on `/api/` it adds the nonce and does
// nothing else.
//
// `parseAccept`, `exactQuality`, `effectiveQuality`, `wantsMarkdown` and
// `varyWithAccept` are ported from jaredsburrows/burrows.tools#279
// (`src/lib/markdown-negotiation.ts`), keeping its semantics and its reasoning
// — with one deliberate divergence: `exactQuality` refuses a media type named
// twice with disagreeing q-values instead of taking whichever came first, which
// made the answer depend on header order (BUGS.md B2). #279 still has the
// `find()` version and wants the same fix.
// This file was JSDoc-annotated JavaScript until the repo grew a package.json,
// a tsconfig.json and a lockfile (#149); it is TypeScript now that there is
// something to check it. Nothing about the build changed: tsconfig.json is
// noEmit, Wrangler bundles this with esbuild the way it bundled the .mjs, and
// Node runs the test beside it by stripping the types — no compile step, no
// emitted file, no dist directory.
//
// The extension is .mts, not .ts, for the same reason it was .mjs and not .js:
// package.json says "type": "commonjs" (it must -- the .github validators are
// CommonJS), and under that Node reads a .ts file as CommonJS, where the
// `export default` below throws on load. .mts is the ESM counterpart, and it is
// what lets src/worker.test.mts import these functions directly. Nothing here
// imports a `cloudflare:` module or touches global state at load time, so
// importing it outside workerd is safe.

// The extension is written out because `allowImportingTsExtensions` is set and
// Node opens the literal path: it does no extension rewriting, and nothing is
// emitted for it to rewrite to.
import { handleA2a } from './a2a.mts';
import { handleMcp } from './mcp.mts';
import { handleOAuth } from './oauth.mts';

/** The media type an agent must name exactly to be served markdown. */
const MARKDOWN_MEDIA_TYPE = 'text/markdown';

/** The hand-written markdown twin of the homepage, served from `/` when negotiated. */
const MARKDOWN_ASSET = '/index.md';

/**
 * The not-found page, asked for by name.
 *
 * The asset router serves 404.html at `/404` as an ordinary page, with a 200:
 * to it the file is an asset like any other, and `not_found_handling:
 * "404-page"` only decides what a path that matches nothing gets. So the one
 * URL whose whole content is "404: Page not found" was the one URL reporting
 * success — a soft 404, which a crawler files as a real page with nothing on
 * it. `/404.html` and `/404/` both redirect here, so this is the only spelling
 * that needs a route. validate-site.ts fails the build if `run_worker_first`
 * stops sending it to this script.
 */
const NOT_FOUND_PATH = '/404';

/**
 * What `/` is allowed to say about caching, pinned on the markdown branch below.
 *
 * Two representations share one URL here, and Cloudflare's cache keys on the URL
 * and `Accept-Encoding` only — it ignores `Vary` for every other request header —
 * so a single stored copy would be handed to every client whatever its `Accept`
 * said: one agent request and the markdown homepage is what browsers and
 * Googlebot get. The only thing that keeps the two apart is that `/` is never
 * stored, which is what this value says. It is the Workers Assets default, so
 * pinning it states what already happens rather than changing it.
 *
 * It is pinned in code because the markdown branch republishes another asset's
 * headers: the response below is `/index.md`'s, returned under the URL `/`, so
 * any `_headers` rule matching `/index.md` — a TTL there looks exactly as
 * reasonable as the one on `/static/js/*` — would otherwise land its
 * `Cache-Control` on `/` (SECURITY.md S6). `validate-site.ts` independently
 * refuses a TTL on `/` itself; neither control covers the other's route.
 */
const UNCACHEABLE = 'public, max-age=0, must-revalidate';

/**
 * Statuses whose responses carry no body. `new Response()` throws when given one
 * of these together with a body, so a blind re-wrap would turn one into a 500.
 * The HTML path asks for none (it forwards no conditionals) and would hand one
 * back as it came. The markdown path does answer 304, and must re-wrap it,
 * because the media type it claims is not the one the asset was served as, so it
 * passes a null body explicitly.
 */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Request headers forwarded onto the subrequest for the twin.
 *
 * Only the two revalidation conditionals, and only because the `ETag` the client
 * is holding came from `/index.md` in the first place: the markdown 200 below
 * passes the asset's own validators through, so the client echoes them back at a
 * URL (`/`) that would otherwise never see them. Without this the twin can never
 * answer 304 and re-sends the whole document on every poll while advertising an
 * `ETag` and `must-revalidate` that invite the revalidation. Everything else the
 * client sent is deliberately dropped: the subrequest is for a different URL and
 * a different representation, so `Accept` stays neutral (see below), and a
 * `Range` or `If-Match` written against `/` has no meaning for `/index.md`.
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
 * Parses `Accept` into media types with their q-values, lower-cased, ignoring
 * other parameters.
 *
 * A malformed q is treated as 1 rather than as a parse failure: RFC 9110 says a
 * recipient that cannot parse a parameter should ignore it, and refusing to
 * serve a page over a bad `;q=` would turn a cosmetic client bug into a broken
 * request.
 *
 * @param header Raw `Accept` header value.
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
 * The q-value the header gives `type` exactly, 0 when it never names it, or
 * `null` when it names it more than once with disagreeing q-values.
 *
 * That last case is refused rather than resolved, and the caller turns it into
 * "HTML". `text/markdown,text/markdown;q=0` and `text/markdown;q=0,text/markdown`
 * are the same two tokens in the other order, and RFC 9110 does not say which
 * one wins; the ported `find()` answered by header order, so the same header
 * flipped its meaning when reordered (BUGS.md B2). Highest-wins and last-wins
 * are both inventions, and one of them has to guess in the direction of serving
 * markdown. Refusing cannot guess wrong: the fallback is HTML, which is the
 * representation every client can read. Duplicates that agree state one value,
 * not two, so they are not ambiguous and go through normally.
 *
 */
function exactQuality(entries: readonly AcceptEntry[], type: string): number | null {
  const named = entries.filter((entry) => entry.type === type);
  if (named.length === 0) return 0;
  const [{ quality }] = named;
  return named.every((entry) => entry.quality === quality) ? quality : null;
}

/**
 * The q-value `type` gets including the `text/` and catch-all wildcards a
 * browser sends, or `null` if any of the three is ambiguous.
 *
 */
function effectiveQuality(entries: readonly AcceptEntry[], type: string): number | null {
  const group = `${type.split('/')[0]}/*`;
  const qualities = [
    exactQuality(entries, type),
    exactQuality(entries, group),
    exactQuality(entries, '*/*'),
  ];
  // Math.max would read a refusal as 0, which is the unsafe direction here: an
  // ambiguous text/html must not lower the bar markdown has to clear.
  if (qualities.includes(null)) return null;
  // `includes` is not a narrowing form, so the assertion is what carries the
  // fact the line above just established -- that no null survives here -- to
  // the type checker. It erases to nothing; `qualities` is untouched at runtime.
  return Math.max(...(qualities as number[]));
}

/**
 * Whether this request asked for markdown instead of HTML.
 *
 * The rule is deliberately narrow: `text/markdown` has to be named *exactly*,
 * with a non-zero q, and be at least as preferred as HTML. Wildcards never
 * select markdown, which is the whole safety property here — every browser on
 * earth ends its `Accept` with a catch-all at `q=0.8`, and `curl` sends nothing
 * but a catch-all, so matching one would serve markdown to ordinary visitors and
 * hand Googlebot a page with no HTML in it. HTML stays the default for
 * everything that does not ask for markdown by name — and for everything that
 * asks ambiguously (see `exactQuality`).
 *
 * @param accept Raw `Accept` header value, if any.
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
 * `Vary` with `Accept` added, preserving whatever was already there.
 *
 * `/` has two representations now, so a cache that was never told the request
 * headers matter is free to hand the markdown to a browser — and `Vary` on the
 * markdown response alone would not help, because the copy a cache is most
 * likely to have stored first is the HTML one. A `Vary: *` is left alone: it
 * already means "never reuse this", which is strictly stronger than anything
 * adding a field name could say.
 *
 * @param existing Current `Vary` value, if any.
 */
export function varyWithAccept(existing: string | null | undefined): string {
  if (!existing || existing.trim() === '') return 'Accept';
  const fields = existing.split(',').map((field) => field.trim());
  if (fields.some((field) => field === '*')) return existing;
  if (fields.some((field) => field.toLowerCase() === 'accept')) return existing;
  return `${existing}, Accept`;
}

/** The header the nonce goes in. */
const CSP = 'content-security-policy';

/**
 * Adds a new nonce to `script-src` on an HTML response.
 *
 * It is for one script this repo does not contain. Cloudflare's bot detection
 * injects an inline script into every HTML page, with the request's ray id and
 * a timestamp in it, so no hash in `_headers` can match it. When the CSP
 * response header carries a nonce, Cloudflare puts that nonce on its script;
 * a policy in a meta tag is not read. The site's own inline scripts do not use
 * it: they are allowed by hash.
 *
 * It has to be new on every response, and unguessable. A nonce written into
 * `_headers` would be the same for everyone, and so would allow any injected
 * script that bothered to read it.
 *
 * So the response is for one visitor: `public` in Cache-Control becomes
 * `private`, or a shared cache could hand the nonce to the next one. A
 * browser's own copy is fine, because the header and the script are stored
 * together. Done here and not in `_headers`, which knows nothing of the nonce.
 *
 * Anything that is not HTML, or has no `script-src` to add to, is left alone.
 *
 * @param headers Changed in place.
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
 * `assets.binding` from wrangler.jsonc: the static asset router, as a binding.
 *
 * Declared here rather than pulled from `@cloudflare/workers-types`, which
 * declares 206 globals and cannot share a program with `@types/node` -- and the
 * test beside this file runs under `node --test` and imports this module, so the
 * two are necessarily one program. Everything this Worker touches (`Request`,
 * `Response`, `Headers`, `URL`) is standard in both runtimes; `ASSETS` was the
 * only Workers-specific name, and this is it.
 */
interface Env {
  ASSETS: { fetch: (input: Request | URL | string) => Promise<Response> };
}

/**
 * `/404`, answered with the page the asset router serves there and the status
 * the page describes.
 */
async function notFoundPage(request: Request, env: Env): Promise<Response> {
  // Only a retrieval has a page to return. Any other method gets the asset
  // router's own answer about that method (405), untouched — calling it a 404
  // would tell the client the method was fine.
  if (request.method !== 'GET' && request.method !== 'HEAD') return env.ASSETS.fetch(request);
  // A bare subrequest: nothing the client sent rides along, so the router can
  // only answer with the page itself. Forwarding the conditionals could turn
  // this into a 304, which is the wrong answer twice over — it has no body to
  // put under the 404, and it tells the client that what it holds for this URL
  // is good.
  const page = await env.ASSETS.fetch(new Request(request.url, { method: request.method }));
  // Anything but the page — a redirect, an error — is the router's to report.
  if (page.status !== 200) return page;
  // The headers are the page's own, which is how the CSP and the rest of what
  // `_headers` puts on every path stay on this response.
  const headers = new Headers(page.headers);
  addScriptNonce(headers);
  return new Response(request.method === 'HEAD' ? null : page.body, { status: 404, headers });
}

export default {
  /**
   * @param request Incoming request; only the paths in `run_worker_first`
   *   reach this handler.
   */
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // The second billed route. `run_worker_first` lists "/mcp" as an exact
    // pattern, so /mcp/server-card — the card this endpoint is advertised by —
    // is still served by the asset router and stays unbilled. Verified under
    // `wrangler dev`, not assumed.
    if (url.pathname === '/mcp') return handleMcp(request, env);
    // The service URL /.well-known/agent-card.json names. Null means "not
    // /a2a"; the card itself is a static asset and never reaches this script.
    const a2a = await handleA2a(request, env);
    if (a2a) return a2a;
    // The two endpoints the OAuth metadata names. Each refuses every request;
    // see oauth.mts for why they exist at all. Null means "not one of mine".
    const refusal = handleOAuth(request);
    if (refusal) return refusal;
    // The not-found page under its own name: same bytes, honest status.
    if (url.pathname === NOT_FOUND_PATH) return notFoundPage(request, env);
    // Retrieval only: negotiating a representation is meaningless for a request
    // that is not asking for one. `/index.html` is absent on purpose — it is
    // redirected to `/` (a 301 in `_redirects`, and the asset router's own
    // html_handling behind that) before this script is ever invoked, so a
    // branch for it would be unreachable code.
    const negotiable = (request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/';

    if (negotiable && wantsMarkdown(request.headers.get('accept'))) {
      // A neutral `Accept` on the subrequest: this fetch names one exact file, so
      // nothing downstream should try to negotiate it a second time. The client's
      // revalidation conditionals ride along, which is the only way this branch
      // can answer anything but a full body.
      const subrequestHeaders = new Headers({ accept: '*/*' });
      for (const name of CONDITIONAL_HEADERS) {
        const value = request.headers.get(name);
        if (value !== null) subrequestHeaders.set(name, value);
      }
      const markdown = await env.ASSETS.fetch(new Request(new URL(MARKDOWN_ASSET, url), {
        method: request.method,
        headers: subrequestHeaders,
      }));
      // A missing or broken twin is a bug; serving no homepage at all is an
      // outage. So anything other than a healthy asset falls through to the HTML
      // below, where CI (validate-site.ts) is what keeps the twin honest. A 304
      // is healthy and is NOT `ok` — `Response.ok` is 200–299 — so it is named
      // here: without it a correct revalidation would fall through and hand the
      // HTML page to a client that asked for markdown and already holds it.
      if (markdown.ok || markdown.status === 304) {
        const headers = new Headers(markdown.headers);
        // The asset is served as text/markdown already, but this response stands
        // in for `/`, so the type it claims is stated here rather than inherited.
        headers.set('content-type', `${MARKDOWN_MEDIA_TYPE}; charset=utf-8`);
        headers.set('vary', varyWithAccept(headers.get('vary')));
        headers.set('x-content-type-options', 'nosniff');
        // Stated here for the same reason as the content type: these are
        // `/index.md`'s headers being published under `/`, and `/` is the URL
        // with two representations on it. See UNCACHEABLE.
        headers.set('cache-control', UNCACHEABLE);
        return new Response(NULL_BODY_STATUSES.has(markdown.status) ? null : markdown.body, {
          status: markdown.status,
          statusText: markdown.statusText,
          headers,
        });
      }
    }

    // Without the conditionals, so the answer is the whole page and never a 304.
    // An ETag covers the file and not its headers: a 304 would leave a stored
    // page on the policy it arrived with, and a new policy on the 304 would not
    // match the nonce already in the stored page.
    const pageHeaders = new Headers(request.headers);
    for (const name of CONDITIONAL_HEADERS) pageHeaders.delete(name);
    const response = await env.ASSETS.fetch(new Request(request, { headers: pageHeaders }));
    if (NULL_BODY_STATUSES.has(response.status)) return response;
    const headers = new Headers(response.headers);
    // Only `/` has a second representation. `/api/` comes through here for the
    // nonce alone.
    if (url.pathname === '/') headers.set('vary', varyWithAccept(headers.get('vary')));
    addScriptNonce(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
