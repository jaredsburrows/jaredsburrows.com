// Unit tests for src/worker.mts — the content negotiation that decides whether
// `/` is HTML or Markdown. This is the half of the feature a deploy cannot tell
// you about: the wrong answer here is invisible in a browser (it looks like the
// site always worked) and wrong for every agent, or — far worse — right for
// agents and wrong for browsers, which would serve Googlebot a page with no
// HTML in it. The truth table below is the contract; `npx wrangler dev` then
// proves the same answers end to end against the real asset router.
//
// Run: node --test src/worker.test.mts
//
// The Worker is imported directly, stub `env.ASSETS` and all: nothing in it
// imports a `cloudflare:` module or touches global state at load time, so Node
// can execute the same code Cloudflare runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import worker, { addScriptNonce, wantsMarkdown, varyWithAccept } from './worker.mts';

// Each row is [Accept header, expected answer, why this row exists].
const TRUTH_TABLE: ReadonlyArray<readonly [string | null | undefined, boolean, string]> = [
  ['text/markdown', true, 'the scanner probe, and the simplest thing an agent can send'],
  ['text/markdown, text/html', true, 'equally preferred is preferred enough — markdown wins ties'],
  ['text/markdown;q=0.9, text/html;q=0.8', true, 'markdown ranked above HTML'],
  ['application/json, text/markdown', true, 'a type we do not serve does not change the answer'],
  ['TEXT/MARKDOWN', true, 'media types are case-insensitive (RFC 9110 8.3.1)'],
  ['text/markdown; charset=utf-8', true, 'parameters other than q are ignored, not parse errors'],
  ['  text/markdown  ', true, 'optional whitespace around the media type'],
  ['text/markdown;q=bogus', true, 'a malformed q is ignored and defaults to 1, not treated as a refusal'],

  ['text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    false, 'a real browser — the row that matters most'],
  ['*/*', false, 'bare curl, and every HTTP client that states no preference'],
  ['text/*', false, 'a group wildcard is not naming markdown either'],
  ['text/markdown;q=0', false, 'q=0 means "not acceptable", the opposite of asking for it'],
  ['text/markdown;q=0.0', false, 'the same refusal spelled with a decimal'],
  ['text/markdown;q=0.5, text/html;q=0.9', false, 'named, but HTML is preferred — so HTML it is'],
  ['text/markdown;q=0.8, */*', false, 'an implicit q=1 catch-all outranks a downweighted markdown'],
  ['application/json', false, 'a type we do not serve, on its own'],
  ['', false, 'an empty header states nothing'],
  [null, false, 'no Accept header at all'],
  [undefined, false, 'the same, as the Headers API can report it'],

  // B2: one media type, two q-values, no answer. Both orders must give the same
  // one, and the only order-independent answer that is never unsafe is HTML.
  ['text/markdown,text/markdown;q=0', false, 'named twice with disagreeing q — ambiguous, so HTML'],
  ['text/markdown;q=0,text/markdown', false, 'the same header reordered must not flip the answer'],
  ['text/markdown;q=0.9,text/markdown;q=0.1', false, 'ambiguous even when both q-values are non-zero'],
  ['text/markdown,text/html;q=0.9,text/html', false, 'the ambiguity may be on the HTML side instead'],
  ['text/markdown,*/*;q=0.8,*/*', false, 'or on the catch-all a browser sends'],
  ['text/markdown,text/markdown', true, 'a repeat that agrees states one value, not two'],
  ['text/markdown;q=0.5,text/markdown;q=0.5', true, 'the same, spelled out on both copies'],
  ['text/markdown;q=0,text/markdown;q=0.0', false, 'agreeing on a refusal is still a refusal'],
];

test('wantsMarkdown truth table', () => {
  for (const [accept, expected, why] of TRUTH_TABLE) {
    assert.equal(wantsMarkdown(accept), expected, `${JSON.stringify(accept)} should be ${expected}: ${why}`);
  }
});

test('varyWithAccept preserves what is already there', () => {
  assert.equal(varyWithAccept(null), 'Accept', 'no existing Vary');
  assert.equal(varyWithAccept(''), 'Accept', 'an empty Vary is no Vary');
  assert.equal(varyWithAccept('   '), 'Accept', 'whitespace is no Vary either');
  assert.equal(varyWithAccept('Accept-Encoding'), 'Accept-Encoding, Accept', 'append, never replace');
  assert.equal(varyWithAccept('Accept'), 'Accept', 'already varying on Accept');
  assert.equal(varyWithAccept('accept-encoding, accept'), 'accept-encoding, accept',
    'field names are case-insensitive, so this must not become "..., accept, Accept"');
  assert.equal(varyWithAccept('*'), '*', 'Vary: * already says "never reuse this" — do not weaken it');
});

/**
 * A stand-in for the `assets` binding.
 *
 * @param files Response per site-absolute path.
 */
const stubAssets = (files: Record<string, Response>): {
  // The `fetch` signature is the binding's, not the narrower one this stub
  // happens to be called with -- a stub that accepted less than the real thing
  // would typecheck the Worker against a binding that does not exist.
  ASSETS: { fetch: (input: Request | URL | string) => Promise<Response> };
  requests: Request[];
  /** What the stub was built from, so one stub can be extended into another. */
  files: Record<string, Response>;
} => {
  const requests: Request[] = [];
  return {
    requests,
    files,
    ASSETS: {
      async fetch(input: Request | URL | string) {
        const request = input instanceof Request ? input : new Request(input);
        requests.push(request);
        const response = files[new URL(request.url).pathname];
        if (!response) return new Response('not found', { status: 404 });
        // The real asset router revalidates, which is the whole point of
        // forwarding the conditional headers: a matching If-None-Match comes
        // back as a bodyless 304 carrying the validators and nothing else.
        const etag = response.headers.get('etag');
        const conditional = (request.headers.get('if-none-match') ?? '')
          .split(',').map((candidate) => candidate.trim()).filter(Boolean);
        if (etag && conditional.includes(etag)) {
          const headers = new Headers(response.headers);
          for (const name of ['content-type', 'content-length']) headers.delete(name);
          return new Response(null, { status: 304, headers });
        }
        return response.clone();
      },
    },
  };
};

// Distinct validators, because the two representations are different documents:
// an ETag handed out for one must never satisfy a conditional request for the
// other, or a cache would be told its HTML is current when it asked for markdown.
const HTML_ETAG = '"index-html"';
const MARKDOWN_ETAG = '"index-md"';

const HTML = new Response('<!DOCTYPE html>', {
  headers: {
    'content-type': 'text/html; charset=utf-8',
    etag: HTML_ETAG,
    link: '</static/css/home.css>; rel=preload; as=style',
    'cache-control': 'public, max-age=0, must-revalidate',
  },
});
// The twin carries a TTL of its own here, because in production it can: the
// markdown response is /index.md's headers republished under /, so every
// _headers rule matching /index.md lands on the negotiated URL (SECURITY.md S6).
// Nothing in _headers gives it one today; these tests are what stops it
// mattering if one is ever added.
const MARKDOWN = new Response('# Jared Burrows\n', {
  headers: {
    'content-type': 'text/markdown; charset=utf-8',
    etag: MARKDOWN_ETAG,
    'cache-control': 'public, max-age=3600',
    link: '<https://jaredsburrows.com/>; rel="canonical"',
  },
});

/** The Workers Assets default, and the only Cache-Control / may answer with. */
const UNCACHEABLE = 'public, max-age=0, must-revalidate';

const homepage = () => stubAssets({ '/': HTML, '/index.md': MARKDOWN });

test('/ with Accept: text/markdown is answered with the twin', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/markdown' },
  }), env);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(response.headers.get('vary'), 'Accept');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), UNCACHEABLE,
    'a TTL on /index.md must not follow the twin onto /, where two representations share one URL');
  assert.equal(response.headers.get('link'), '<https://jaredsburrows.com/>; rel="canonical"',
    'the twin names / as canonical, and none of the HTML page\'s preloads come with it');
  assert.equal(await response.text(), '# Jared Burrows\n');

  // One subrequest, for the twin, with a neutral Accept: this fetch names an
  // exact file, so nothing downstream should negotiate it a second time.
  assert.equal(env.requests.length, 1);
  assert.equal(new URL(env.requests[0].url).pathname, '/index.md');
  assert.equal(env.requests[0].headers.get('accept'), '*/*');
});

test('/ from a browser is answered with HTML, and told to vary', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  }), env);

  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('vary'), 'Accept');
  assert.equal(response.headers.get('link'), '</static/css/home.css>; rel=preload; as=style',
    '_headers still reaches the client through the binding');
  assert.equal(await response.text(), '<!DOCTYPE html>');
  assert.equal(new URL(env.requests[0].url).pathname, '/');
});

test('a markdown revalidation with a matching ETag is answered 304, not re-sent', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/markdown', 'if-none-match': MARKDOWN_ETAG },
  }), env);

  assert.equal(response.status, 304);
  assert.equal(response.body, null, 'a 304 carries no body — constructing one with a body throws');
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8',
    'the client is being told its markdown copy is current, so the 304 must not claim to be HTML');
  assert.equal(response.headers.get('vary'), 'Accept',
    'the twin subrequest never matches the _headers "/" rule, so this one is on the Worker');
  assert.equal(response.headers.get('cache-control'), UNCACHEABLE,
    'a 304 refreshes the stored headers, so an unpinned TTL would poison / on revalidation too');
  assert.equal(response.headers.get('etag'), MARKDOWN_ETAG);

  assert.deepEqual(env.requests.map((request) => new URL(request.url).pathname), ['/index.md'],
    'a 304 is not `ok`, and must still not fall through to the HTML page');
  assert.equal(env.requests[0].headers.get('if-none-match'), MARKDOWN_ETAG,
    'the conditional has to reach the asset router or the twin can never answer 304');
});

test('a markdown revalidation with a stale ETag gets the whole twin', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/markdown', 'if-none-match': '"stale"' },
  }), env);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(response.headers.get('vary'), 'Accept');
  assert.equal(await response.text(), '# Jared Burrows\n');
});

test('the HTML ETag does not satisfy a conditional markdown request', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/markdown', 'if-none-match': HTML_ETAG },
  }), env);

  // The two representations share a URL but not a validator. Answering 304 here
  // would leave the client serving HTML it believes is the markdown homepage.
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('etag'), MARKDOWN_ETAG);
  assert.equal(await response.text(), '# Jared Burrows\n');
});

test('If-Modified-Since rides along, and nothing else does', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: {
      accept: 'text/markdown',
      'if-modified-since': 'Wed, 17 Sep 2026 00:00:00 GMT',
      'if-none-match': MARKDOWN_ETAG,
      cookie: 'session=secret',
      range: 'bytes=0-9',
    },
  }), env);

  const [subrequest] = env.requests;
  assert.equal(subrequest.headers.get('if-modified-since'), 'Wed, 17 Sep 2026 00:00:00 GMT');
  assert.equal(subrequest.headers.get('if-none-match'), MARKDOWN_ETAG);
  assert.equal(subrequest.headers.get('accept'), '*/*',
    'the subrequest names one exact file, so it must not be negotiated again');
  assert.equal(subrequest.headers.get('cookie'), null,
    'the twin is a static file: forwarding credentials to it buys nothing');
  assert.equal(subrequest.headers.get('range'), null,
    'a byte range written against / does not describe /index.md');
  assert.equal(response.status, 304);
});

test('a conditional request from a browser reaches the asset router without its conditionals', async () => {
  const env = homepage();
  const browserAccept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: browserAccept, 'if-none-match': HTML_ETAG, 'if-modified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' },
  }), env);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<!DOCTYPE html>');
  const [subrequest] = env.requests;
  assert.equal(env.requests.length, 1);
  assert.equal(subrequest.url, 'https://jaredsburrows.com/');
  assert.equal(subrequest.headers.get('if-none-match'), null);
  assert.equal(subrequest.headers.get('if-modified-since'), null);
  assert.equal(subrequest.headers.get('accept'), browserAccept, 'the rest of the request is forwarded as it came');
});

test('a missing twin falls through to HTML rather than failing the homepage', async () => {
  const env = stubAssets({ '/': HTML });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/markdown' },
  }), env);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await response.text(), '<!DOCTYPE html>');
  assert.deepEqual(env.requests.map((request) => new URL(request.url).pathname), ['/index.md', '/'],
    'the twin is tried first, and the HTML is the fallback');
});

test('a 304 the asset router sends unasked is handed back with no body', async () => {
  const env = stubAssets({
    '/': new Response(null, { status: 304, headers: { etag: '"abc"', vary: 'Accept' } }),
  });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/'), env);

  // Re-wrapping a 304 with a body throws, which would turn it into a 500.
  assert.equal(response.status, 304);
  assert.equal(response.headers.get('etag'), '"abc"');
  assert.equal(response.headers.get('vary'), 'Accept', '_headers is what puts Vary on this one');
});

test('an existing Vary is appended to, not overwritten', async () => {
  const env = stubAssets({
    '/': new Response('<!DOCTYPE html>', { headers: { vary: 'Accept-Encoding' } }),
  });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/'), env);

  assert.equal(response.headers.get('vary'), 'Accept-Encoding, Accept');
});

test('only GET and HEAD negotiate', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    method: 'POST',
    headers: { accept: 'text/markdown' },
  }), env);

  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8',
    'a request that is not retrieving a representation does not negotiate one');
  assert.deepEqual(env.requests.map((request) => request.method), ['POST']);
});

test('a HEAD request negotiates and keeps its method', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    method: 'HEAD',
    headers: { accept: 'text/markdown' },
  }), env);

  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.deepEqual(env.requests.map((request) => request.method), ['HEAD'],
    'the subrequest must not turn a HEAD into a GET');
});

test('paths other than / are passed straight through', async () => {
  const env = stubAssets({
    '/static/css/home.css': new Response('body{}', {
      headers: { 'content-type': 'text/css', 'cache-control': 'public, max-age=3600' },
    }),
  });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/static/css/home.css', {
    headers: { accept: 'text/markdown' },
  }), env);

  // In production run_worker_first: ["/"] means this request never reaches the
  // Worker at all; if it ever does, it must still be an ordinary asset serve.
  assert.equal(response.headers.get('content-type'), 'text/css');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600',
    'only / has two representations, so the uncacheable pin must not reach the TTLs _headers sets');
  assert.equal(await response.text(), 'body{}');
  assert.deepEqual(env.requests.map((request) => new URL(request.url).pathname), ['/static/css/home.css']);
});

test('the HTML branch keeps the cache headers the asset router gave it', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', {
    headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  }), env);

  // Nothing is pinned here: this response is / answering as itself, so its
  // Cache-Control arrives from the asset router and _headers, and a TTL wrongly
  // added there is validate-site.ts's half of the same invariant.
  assert.equal(response.headers.get('cache-control'), UNCACHEABLE);
});
// --- /404: the not-found page asked for by name. The asset router serves it
// there as an ordinary page, with a 200, so the one URL that says "Page not
// found" was the one that reported success.
const NOT_FOUND_ETAG = '"404-html"';
const notFoundAsset = () => stubAssets({
  '/404': new Response('<!DOCTYPE html><title>404: Page not found</title>', {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      etag: NOT_FOUND_ETAG,
      'cross-origin-opener-policy': 'same-origin',
    },
  }),
});

test('/404 is answered with the not-found page under a 404 status', async () => {
  const env = notFoundAsset();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/404'), env);

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin',
    'the headers _headers put on the page were dropped with its status');
  assert.match(await response.text(), /404: Page not found/, 'the 404 lost the page that explains it');
  assert.equal(response.headers.get('vary'), null, '/404 has one representation; only / varies on Accept');
});

// A 304 says "what you hold for this URL is current" — a success, with no body
// to put under a 404. The conditionals are not forwarded, so it cannot happen.
test('a conditional request for /404 is still answered 404, never 304', async () => {
  const env = notFoundAsset();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/404', {
    headers: { 'if-none-match': NOT_FOUND_ETAG, 'if-modified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' },
  }), env);

  assert.equal(response.status, 404);
  assert.match(await response.text(), /404: Page not found/);
  const [subrequest] = env.requests;
  assert.equal(subrequest.headers.get('if-none-match'), null);
  assert.equal(subrequest.headers.get('if-modified-since'), null);
});

test('HEAD /404 is a 404 with no body', async () => {
  const env = notFoundAsset();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/404', { method: 'HEAD' }), env);

  assert.equal(response.status, 404);
  assert.equal(await response.text(), '');
  assert.equal(env.requests[0].method, 'HEAD');
});

test('/404 does not negotiate markdown', async () => {
  const env = stubAssets({ ...notFoundAsset().files, '/index.md': MARKDOWN });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/404', {
    headers: { accept: 'text/markdown' },
  }), env);

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.deepEqual(env.requests.map((request) => new URL(request.url).pathname), ['/404']);
});

// The asset router answers a write to an asset with 405. That is its answer to
// give: re-labelling it 404 would tell the client the method was fine.
test('a method other than GET or HEAD on /404 is left to the asset router', async () => {
  const env = stubAssets({ '/404': new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } }) });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/404', { method: 'POST' }), env);

  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET, HEAD');
  assert.equal(env.requests[0].method, 'POST');
});

// Anything but the page itself is not this branch's to dress up: a redirect or
// an error from the router goes back as the router sent it.
test('a /404 the asset router does not answer 200 is passed through unchanged', async () => {
  const env = stubAssets({ '/404': new Response(null, { status: 307, headers: { location: '/somewhere' } }) });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/404'), env);

  assert.equal(response.status, 307);
  assert.equal(response.headers.get('location'), '/somewhere');
});

// --- The CSP nonce. Cloudflare injects an inline script into HTML and copies
// a nonce onto it from the CSP response header, if there is one.
const POLICY = "default-src 'self'; script-src 'self' 'sha256-abc='; style-src 'self'";
const NONCED = /^default-src 'self'; script-src 'self' 'sha256-abc=' 'nonce-([A-Za-z0-9+/]{22}==)'; style-src 'self'$/;
const page = (extra: Record<string, string> = {}) => new Response('<!DOCTYPE html>', {
  headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': POLICY, ...extra },
});

test('every HTML page the Worker serves gets a new nonce in script-src', async () => {
  const env = stubAssets({ '/': page(), '/api/': page(), '/404': page() });
  const nonces: string[] = [];
  for (const path of ['/', '/', '/api/', '/404']) {
    const response = await worker.fetch(new Request(`https://jaredsburrows.com${path}`), env);
    const policy = response.headers.get('content-security-policy') ?? '';
    assert.match(policy, NONCED, path);
    nonces.push(NONCED.exec(policy)?.[1] ?? '');
  }
  assert.equal(new Set(nonces).size, nonces.length, 'a nonce was used twice, so a script could be written to carry it');
});

test('addScriptNonce leaves alone what it has nothing to add to', () => {
  for (const [why, init] of [
    ['no policy', { 'content-type': 'text/html' }],
    ['not HTML', { 'content-type': 'text/markdown', 'content-security-policy': POLICY }],
    ['no type', { 'content-security-policy': POLICY }],
    ['no script-src', { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'; script-src-elem 'self'" }],
  ] as Array<[string, Record<string, string>]>) {
    const headers = new Headers(init);
    addScriptNonce(headers);
    assert.deepEqual([...headers], [...new Headers(init)], why);
  }
});

test('the markdown homepage gets no nonce', async () => {
  const env = stubAssets({ '/': page(), '/index.md': new Response('# Jared Burrows\n', {
    headers: { 'content-type': 'text/markdown; charset=utf-8', 'content-security-policy': POLICY },
  }) });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/', { headers: { accept: 'text/markdown' } }), env);
  assert.equal(response.headers.get('content-security-policy'), POLICY);
});

// S61: a 304 would leave the stored page on the policy it arrived with, since
// an ETag covers the file and not its headers.
test('an HTML page is always sent whole, with the current policy', async () => {
  const env = stubAssets({ '/': page({ etag: HTML_ETAG }), '/api/': page({ etag: HTML_ETAG }) });
  for (const path of ['/', '/api/']) {
    const response = await worker.fetch(new Request(`https://jaredsburrows.com${path}`, { headers: { 'if-none-match': HTML_ETAG } }), env);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-security-policy') ?? '', NONCED, path);
    assert.equal(await response.text(), '<!DOCTYPE html>', path);
  }
});

// S62: a shared cache would hand one visitor's nonce to the next.
test('a response with a nonce is private, for as long as it was cacheable', async () => {
  const env = stubAssets({
    '/': page({ 'cache-control': UNCACHEABLE }),
    '/api/': page({ 'cache-control': 'public, max-age=3600' }),
    '/404': page({ 'cache-control': UNCACHEABLE }),
  });
  for (const [path, expected] of [
    ['/', 'private, max-age=0, must-revalidate'],
    ['/api/', 'private, max-age=3600'],
    ['/404', 'private, max-age=0, must-revalidate'],
  ]) {
    const response = await worker.fetch(new Request(`https://jaredsburrows.com${path}`), env);
    assert.equal(response.headers.get('cache-control'), expected, path);
  }
});

test('/api/ keeps its own headers and does not vary on Accept', async () => {
  const env = stubAssets({ '/api/': page({ allow: 'GET, HEAD' }) });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/api/', { headers: { accept: 'text/markdown' } }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('allow'), 'GET, HEAD');
  assert.equal(response.headers.get('vary'), null, 'only / has two representations');
  assert.equal(await response.text(), '<!DOCTYPE html>');
});

test('/mcp is handed to the MCP server, not the asset router', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/mcp', {
    method: 'OPTIONS',
  }), env);
  assert.equal(response.status, 204, 'the MCP preflight, not a 404 from the assets stub');
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(env.requests.length, 0, '/mcp must never reach the asset router');
});

test('/a2a is handed to the A2A endpoint, not the asset router', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/a2a', {
    method: 'OPTIONS',
  }), env);
  assert.equal(response.status, 204, 'the A2A preflight, not a 404 from the assets stub');
  assert.match(response.headers.get('access-control-allow-headers') ?? '', /A2A-Version/);
  assert.equal(env.requests.length, 0, '/a2a must never reach the asset router');
});

test('/mcp/server-card is not captured by the /mcp route', async () => {
  const env = stubAssets({ '/mcp/server-card': new Response('{}', {
    headers: { 'content-type': 'application/mcp-server-card+json' },
  }) });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/mcp/server-card'), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/mcp-server-card+json',
    'the card is a static asset — run_worker_first is exact-match on /mcp');
});

test('the two OAuth endpoints are answered by the Worker, not the asset router', async () => {
  const env = homepage();
  const authorize = await worker.fetch(new Request(
    'https://jaredsburrows.com/oauth/authorize?response_type=code&redirect_uri=https%3A%2F%2Fevil.example'), env);
  assert.equal(authorize.status, 400, 'the refusal, not a 404 from the assets stub');
  assert.equal(authorize.headers.get('location'), null);

  const token = await worker.fetch(new Request('https://jaredsburrows.com/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  }), env);
  assert.equal(token.status, 400);
  assert.equal((await token.json() as { error: string }).error, 'unsupported_grant_type');
  assert.equal(env.requests.length, 0, 'neither endpoint may reach the asset router');
});

test('/oauth/jwks.json is not captured by the OAuth routes', async () => {
  const env = stubAssets({ '/oauth/jwks.json': new Response('{"keys":[]}', {
    headers: { 'content-type': 'application/json' },
  }) });
  const response = await worker.fetch(new Request('https://jaredsburrows.com/oauth/jwks.json'), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"keys":[]}',
    'the key set is a static asset — the routes are exact matches on the two endpoints');
});

test('/ is unaffected by the second route', async () => {
  const env = homepage();
  const response = await worker.fetch(new Request('https://jaredsburrows.com/'), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
});

// SECURITY.md S47: COOP is set only in _headers, on /*, which the asset router
// applies to both /index.md and /. The Worker builds neither header set from
// scratch, so it must carry the binding's value through on both branches.
test('Cross-Origin-Opener-Policy from _headers survives both representations of /', async () => {
  const coop = { 'cross-origin-opener-policy': 'same-origin' };
  const env = () => stubAssets({
    '/': new Response('<!DOCTYPE html>', { headers: { 'content-type': 'text/html; charset=utf-8', ...coop } }),
    '/index.md': new Response('# Jared Burrows\n', { headers: { 'content-type': 'text/markdown; charset=utf-8', ...coop } }),
  });
  for (const accept of ['text/html', 'text/markdown']) {
    const response = await worker.fetch(new Request('https://jaredsburrows.com/', { headers: { accept } }), env());
    assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin', `Accept: ${accept}`);
  }
});
