#!/usr/bin/env node
// Validates cross-file invariants that node --check and vnu cannot see.
// Most checks below are a regression that actually shipped or nearly did:
// - the _headers CSP and its index.html meta mirror drifting apart
// - the CSP missing a host the page really loads from (talk embeds were
//   blocked in production for a month this way)
// - the CSP missing an origin Cloudflare injects at the edge rather than one
//   the markup loads, which blocked the Web Analytics beacon (September 2026)
// - home.js targeting an id index.html no longer has (emptied the live
//   Presentations section in July 2026)
// - the talks existing only as JavaScript: index.html shipped an empty list for
//   home.js to fill, so the no-script page said there were none (found by an
//   audit, December 2026). They are markup now, and held to talks.js below
// - an embed iframe built without an explicit referrerpolicy, which broke
//   both YouTube talks with Error 153 in September 2026 — that one is now
//   asserted against a mounted DOM in .github/embed-referrerpolicy.test.mts
//   instead of here; see the note where it used to live
// - a page or _headers preload referencing a local file that doesn't exist,
//   including the same-origin ABSOLUTE references (og:image, twitter:image,
//   the JSON-LD image) a rename leaves dangling: image TTLs are 30 days and a
//   Cloudflare purge never reaches a browser cache, so renaming the file is
//   the only cache-bust there is and half a rename is a 30-day 404
// - a page with no canonical URL: /api/ shipped without one, so nothing told a
//   crawler that /api/index.html or /api/?utm_source=x is the same page
// - /auth.md losing the H1 that agent discovery matches on
// - /index.md, the markdown twin of the homepage, drifting away from the talks
//   index.html publishes (no page renders it, so only an agent would notice)
// - two _headers rules setting the same header on overlapping paths
//   (values from all matching rules comma-join into one broken header)
// - a cache TTL on /, which is content-negotiated: Cloudflare's cache ignores
//   Vary, so a stored copy would be served to every client whatever it asked
//   for (this one has not shipped — it is the one _headers edit that would
//   hand the markdown homepage to browsers, and nothing else would go red)
// The API catalog, JSON-LD and llms.txt checks are the exception: nothing has
// broken yet, because all three are new. The catalog exists because RFC 9727
// makes machine-read promises about other files, and a broken one is invisible from
// a browser — no page renders it, so only an agent hitting a 404 would ever
// find out. JSON-LD fails the same way: no browser renders it, so one trailing
// comma makes search engines drop the whole block off a page that still looks
// perfect. /llms.txt is the purest case of the three: it holds no content of
// its own, only links to the rest of this tree, so a rename anywhere leaves it
// pointing at a 404 that nothing else in the build can see.
// Usage: node .github/validate-site.ts [site root]
'use strict';

// Node's built-ins are required, not imported: these files are CommonJS and stay
// that way (package.json pins "type": "commonjs"). The `typeof import(...)`
// annotations are types, not imports -- they erase completely, so the runtime is
// the same `require` it has always been. They are needed because TypeScript
// resolves a bare `require()` to `any` in a .ts file, where it special-cased and
// typed it in .js: without them `fs.readFileSync` returns `any` and every string
// derived from a file silently stops being checked.
const crypto: typeof import('crypto') = require('crypto');
const fs: typeof import('fs') = require('fs');
const path: typeof import('path') = require('path');
const { isDeepStrictEqual }: typeof import('util') = require('util');
const { imageSize }: typeof import('./image-size.mts') = require('./image-size.mts');

const root = path.resolve(process.argv[2] ?? path.join(__dirname, '..'));
/** @param name Site-relative path, e.g. 'static/js/home.js'. */
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
const errors: string[] = [];
const bad = (message: string) => errors.push(message);
// Printed as GitHub annotations. They show on the run and fail nothing.
const warnings: { file: string, message: string }[] = [];
// The second argument is the time to check against, so a test can set it.
const now = Date.parse(process.argv[3] ?? new Date().toISOString());
if (Number.isNaN(now)) bad(`${process.argv[3]} is not a time this can read — pass an ISO 8601 date and time, or nothing for the current time`);
// `catch (error)` binds `unknown` under checkJs. This returns exactly what
// `error.message` returned before -- including `undefined` for a non-Error
// throw -- so every message below reads the same; it only moves the assertion
// out of five template literals that were unreadable with a cast inline.
const messageOf = (error: unknown): string => (error as Error).message;

const indexHtml = read('index.html');
const notFoundHtml = read('404.html');
const apiHtml = read('api/index.html');
const sitemapXml = read('sitemap.xml');
const headers = read('_headers');
const redirects = read('_redirects');
const robotsTxt = read('robots.txt');
const homeJs = read('static/js/home.js');
// The blog, as build-blog.mts wrote it: none until posts/ has one. Each page is
// served at its path without .html, and index.html at /blog/.
const blogPages = (fs.existsSync(path.join(root, 'blog')) ? fs.readdirSync(path.join(root, 'blog')) : [])
  .filter((name) => name.endsWith('.html'))
  .map((name): [file: string, html: string, pathname: string] =>
    [`blog/${name}`, read(`blog/${name}`), `/blog/${name.replace(/(?:^index)?\.html$/, '')}`]);

// --- CSP parity: _headers is production, the meta tag is the GH Pages mirror.
// frame-ancestors is header-only by spec, so it may exist only in _headers.
/**
 * Reads a policy the way a browser does: directive names in any case, and the
 * first of two with one name. A second is reported, because it is ignored.
 *
 * @param where The policy's name in a message.
 * @returns Directive name to its sorted source list.
 */
const parseCsp = (csp: string, where: string): Map<string, string[]> => {
  const directives = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [written, ...sources] = part.trim().split(/\s+/);
    const name = written.toLowerCase();
    if (!name) continue;
    if (directives.has(name)) {
      bad(`${where} has ${name} twice — a browser obeys the first and ignores the second. Keep one`);
      continue;
    }
    directives.set(name, sources.sort());
  }
  return directives;
};

const metaMatch = indexHtml.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
const headerMatch = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
if (!metaMatch) bad('index.html: meta CSP tag not found');
if (!headerMatch) bad('_headers: Content-Security-Policy line not found');

const headerCsp: Map<string, string[]> = headerMatch ? parseCsp(headerMatch[1], '_headers CSP') : new Map();
if (metaMatch && headerMatch) {
  const metaCsp = parseCsp(metaMatch[1], 'index.html meta CSP');
  // The one difference allowed, and required: the meta tag's script-src is the
  // header's with 'unsafe-inline' where the hashes are. Both policies apply to
  // the page, and the script Cloudflare injects can satisfy a hash or a nonce
  // only through the header.
  const expectedMeta = new Map(headerCsp);
  const headerScripts = headerCsp.get('script-src');
  if (headerScripts) {
    expectedMeta.set('script-src', [...headerScripts.filter((source) => !source.startsWith("'sha256-")), "'unsafe-inline'"].sort());
  }
  for (const name of new Set([...metaCsp.keys(), ...headerCsp.keys()])) {
    const meta = metaCsp.get(name);
    const header = expectedMeta.get(name);
    if (!meta && name === 'frame-ancestors') continue;
    if (!meta) bad(`CSP drift: ${name} is in _headers but not the index.html meta mirror`);
    else if (!header) bad(`CSP drift: ${name} is in the index.html meta mirror but not _headers`);
    else if (meta.join(' ') !== header.join(' ')) {
      bad(`CSP drift: ${name} differs — the meta tag should say [${header.join(' ')}], from _headers, and says [${meta.join(' ')}]`);
    }
  }
}

// --- CSP coverage: every external origin the site actually uses must be
// allowed by the right directive ('self' covers everything same-origin).
/**
 * @param source One CSP source expression, possibly a `*.` wildcard.
 */
const matchesSource = (origin: string, source: string) =>
  source === origin
  || (source.startsWith('https://*.') && origin.startsWith('https://')
      && origin.slice('https://'.length).endsWith(`.${source.slice('https://*.'.length)}`));

/**
 * @param why Reported to the developer when the check fails.
 */
const requireCsp = (directive: string, origin: string, why: string) => {
  const sources = headerCsp.get(directive) ?? [];
  if (!sources.some((source) => matchesSource(origin, source))) {
    bad(`CSP: ${directive} does not allow ${origin} (${why})`);
  }
};

for (const [, origin] of homeJs.matchAll(/fetch\('(https:\/\/[^/']+)/g)) {
  requireCsp('connect-src', origin, 'home.js fetches it');
}
// Talk embeds and their file:// preview thumbnails, built in home.js; each
// requirement drops out automatically if home.js stops using the host.
const embedHosts = [
  ['frame-src', 'https://www.youtube-nocookie.com', 'home.js embeds talk videos'],
  ['frame-src', 'https://speakerdeck.com', 'home.js embeds talk slides'],
  ['img-src', 'https://img.youtube.com', 'home.js file:// fallback thumbnails'],
  ['img-src', 'https://speakerd.s3.amazonaws.com', 'home.js file:// fallback thumbnails'],
];
for (const [directive, origin, why] of embedHosts) {
  if (homeJs.includes(origin)) requireCsp(directive, origin, why);
}
for (const [, origin] of indexHtml.matchAll(/<script[^>]+src="(https:\/\/[^"/]+)/g)) {
  requireCsp('script-src', origin, 'index.html loads it as a script');
}
for (const [, origin] of indexHtml.matchAll(/<iframe[^>]+src="(https:\/\/[^"/]+)/g)) {
  requireCsp('frame-src', origin, 'index.html embeds it as an iframe');
}

// --- Measurement CSP coverage: a GA4 hit does not stay on the tag's own
// origin. gtag.js fans /g/collect out to google-analytics.com, to
// analytics.google.com, and — with Google signals on the property — to
// stats.g.doubleclick.net and www.google.com. None of that is visible in the
// markup, so the loops above cannot infer it; every one of these was blocked
// in production until listed (PageSpeed console, September 2026).
// Note the apex: `https://*.analytics.google.com` does NOT match
// `analytics.google.com` — a `*.` source requires at least one label in front
// — so the wildcard that looks like it covers the apex silently does not.
const measurementEndpoints = [
  ['https://www.google-analytics.com', 'gtag.js posts /g/collect there'],
  ['https://analytics.google.com', 'gtag.js posts /g/collect to the apex, which no *. wildcard covers'],
  ['https://stats.g.doubleclick.net', 'Google signals posts /g/collect there'],
  ['https://www.google.com', 'Google signals posts /g/collect and /ccm/collect there'],
];
// Gate on the tag actually being loaded, so removing analytics drops the
// requirement instead of freezing it in. The loader URL is matched by parsed
// host and path, not by a substring or a regex over the raw HTML: a pattern
// like /googletagmanager\.com\/gtag\/js/ is unanchored at both ends, so both
// `https://notgoogletagmanager.com/gtag/js` and any URL merely carrying that
// text in a query string satisfy it. GTM's own loader builds its URL inline
// rather than a src attribute, so this scans every URL in the file, not just
// the ones the <script src> loop above can see.
const TAG_HOST = 'www.googletagmanager.com';
const TAG_PATHS = new Set(['/gtag/js', '/gtm.js']);
const loadsTag = [...indexHtml.matchAll(/https:\/\/[^\s"'<>]+/g)].some(([reference]) => {
  let url;
  try {
    url = new URL(reference);
  } catch {
    return false;
  }
  return url.host === TAG_HOST && TAG_PATHS.has(url.pathname);
});
if (loadsTag) {
  for (const [origin, why] of measurementEndpoints) {
    requireCsp('connect-src', origin, why);
  }
}

// --- Edge-injected CSP coverage: Cloudflare injects its Web Analytics RUM
// beacon into every proxied HTML response. That tag is added after these files
// leave the build, so index.html contains no reference to it and none of the
// markup loops above can infer it — yet the script-src violation is real and
// fired on every page view until listed (PageSpeed console, September 2026).
// Unlike the measurement endpoints there is no in-repo signal to gate on: the
// injection is a zone setting, not a file. So if Web Analytics is ever turned
// off for the zone, delete this block and both sources with it rather than
// leaving origins trusted for script execution that nothing loads any more.
const edgeInjectedOrigins = [
  ['script-src', 'https://static.cloudflareinsights.com', 'Cloudflare injects beacon.min.js into proxied HTML'],
  ['connect-src', 'https://cloudflareinsights.com', 'the beacon posts RUM samples to its /cdn-cgi/rum'],
];
for (const [directive, origin, why] of edgeInjectedOrigins) {
  requireCsp(directive, origin, why);
}

// --- Embed referer: the talk iframes are cross-origin, and YouTube's player
// refuses to configure without a referer. A document Referrer-Policy of
// same-origin sends none cross-origin — a Cloudflare zone rule applied exactly
// that for a month (B1/B2) — so home.js pins referrerpolicy on the frames it
// builds and they keep their referer whatever the document policy later says.
// That invariant is NOT asserted here any more. Three rounds of hardening
// (B3, then B4/B5, then B7-B12 and S23-S26) tried to read it out of home.js's
// source text and were defeated eleven times — a decoy element, a call after
// `return`, an early conditional return, a reassigned local, a later
// removeAttribute, a ternary handing back the other frame, an unused
// textually-earlier builder, a call in a callback that never runs — because
// each defeat is a data-flow or reachability question no text scan can answer,
// and twice the scan red-lighted correct code (B12, S28). It now lives in
// .github/embed-referrerpolicy.test.mts, which mounts index.html in a DOM,
// drives the accordion so the lazily-built embeds exist, and asserts the
// policy on the iframes that are actually there. Do not re-add a scan here.

// --- HTML <-> JS contract: ids home.js looks up must exist in index.html.
for (const [, id] of homeJs.matchAll(/getElementById\('([^']+)'\)/g)) {
  if (!indexHtml.includes(`id="${id}"`)) {
    bad(`home.js targets #${id} but index.html has no id="${id}"`);
  }
}

// Declared here rather than beside sameOriginPath below because checkLocal
// resolves against it too, and everything under it is a caller.
const SITE_ORIGIN = 'https://jaredsburrows.com';

// --- Referenced local files must exist (pages plus _headers preloads).
// Each reference is resolved the way a client resolves it — through the URL
// parser, against the site origin — so `..` segments collapse before the path
// is used, and the normalized path must then land inside this tree. Both steps
// are load-bearing (S12): slicing the origin off and stripping one leading
// slash let a `..` walk out of the repo, and `fs.existsSync` happily confirmed
// a file the site does not serve. Every real client normalizes
// https://jaredsburrows.com/../../etc/hosts to /etc/hosts on this origin and
// gets a 404, so a check that passes it is a gate that fails open.
/**
 * Where in this tree a reference lands, without asking whether anything is
 * there: checkLocal wants existence, the link-preview check a measurable file.
 * @param reference The href/src as written.
 * @param base Path of the page the reference was written on. A relative
 *   reference resolves against it, exactly as it does in a browser: `x.json`
 *   on /api/ is /api/x.json. Everything that is not a page is read from the
 *   site root, which is the default.
 * @returns The path, or why there is none, worded to follow the reference.
 */
const resolveLocal = (reference: string, base = '/'): { target: string } | { problem: string } => {
  let url;
  try {
    url = new URL(reference, `${SITE_ORIGIN}${base}`);
  } catch {
    return { problem: 'which is not a URL any client can resolve' };
  }
  if (url.origin !== SITE_ORIGIN) {
    return { problem: `which resolves to ${url.origin} — this site can only serve its own origin` };
  }
  // Decode before the containment check, not after: `%2e%2e%2f` is one opaque
  // segment to the URL parser and only becomes `../` here.
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return { problem: 'whose path is not valid percent-encoding' };
  }
  const target = path.resolve(root, `.${pathname}`);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { problem: 'which escapes the site root — no client can fetch a path outside this origin' };
  }
  return { target };
};
/**
 * @param source File the reference was found in, for the message.
 * @param reference The href/src as written.
 * @param base See resolveLocal.
 * @returns The file the reference resolves to, or undefined when it resolves
 *   to nothing this site serves — which has then already been reported. Most
 *   callers only want the report; the agent skills check reads the file.
 */
const checkLocal = (source: string, reference: string, base = '/'): string | undefined => {
  const resolved = resolveLocal(reference, base);
  if ('problem' in resolved) {
    bad(`${source} references ${reference}, ${resolved.problem}`);
    return;
  }
  // A page is served without its .html, which is how a link to a post is written.
  const target = [resolved.target, `${resolved.target}.html`].find((file) => fs.existsSync(file));
  if (target === undefined) bad(`${source} references missing file ${reference}`);
  return target;
};
// An absolute URL back to this origin names a file in this tree just as surely
// as a relative path does. og:image and twitter:image have to be absolute for
// the scrapers, so skipping every https: reference left them unchecked: a
// rename of static/image/avatar-460.jpg landed half-done with CI green
// (.team/SECURITY.md S11). With image TTLs at 30 days and Cloudflare purge
// unable to reach a browser cache, the rename IS the cache-bust — so every
// reference to a renamed asset has to move in the same commit.
//
// Which references are ours is decided by the PARSED host, never by a string
// prefix (S18). `https://jaredsburrows.com/…` is only one of the forms every
// client resolves to this origin: `//jaredsburrows.com/…` (protocol-relative,
// and an ordinary thing to write in an og:image), `http://…`,
// `HTTPS://JaredsBurrows.COM/…` and the default-port `…:443/…` all land here
// too, and a prefix test skips every one of them as "off-origin" — so the S11
// rename invariant could be switched back off by REWRITING a reference rather
// than deleting it. Host equality keeps out the lookalikes the trailing slash
// used to handle: jaredsburrows.com.evil.test and notjaredsburrows.com are
// different hosts and stay off-origin, and so does other.jaredsburrows.com,
// a real subdomain this repo does not serve. Only the one host this tree is
// deployed to belongs in the set; adding another has to be a deliberate edit.
const SITE_HOSTS = new Set([new URL(SITE_ORIGIN).host]);
// Only a value carrying an authority (`scheme://host` or `//host`) can be a
// same-origin ABSOLUTE reference. Relative values are the callers' business,
// and resolving them here would turn prose like
// content="width=device-width, initial-scale=1" into a file reference.
// Backslashes count as separators because the URL parser treats them as such
// for http(s): `https:/\jaredsburrows.com/x` loads this origin in a browser.
const AUTHORITY = /^(?:[a-z][a-z0-9+.-]*:)?[\\/]{2}[^\\/?#]*/i;
/**
 * @returns The path as written, or undefined when the
 *   reference is not a same-origin absolute URL. Callers test `!== undefined`.
 */
const sameOriginPath = (reference: string): string | undefined => {
  const authority = reference.match(AUTHORITY);
  if (!authority) return undefined;
  let url;
  try {
    url = new URL(reference, `${SITE_ORIGIN}/`);
  } catch {
    return undefined;
  }
  if (!SITE_HOSTS.has(url.host) || !['http:', 'https:'].includes(url.protocol)) return undefined;
  // What follows the authority is handed on AS WRITTEN, not as the parser
  // normalized it, so checkLocal reports the reference the author typed and
  // still runs its own resolution and containment check over it (S12).
  const rest = reference.slice(authority[0].length);
  // A remainder starting with two separators would re-parse as another
  // authority instead of a path, so that one shape passes the whole reference
  // on and checkLocal resolves it as the absolute URL it already is.
  return /^[\\/]{2}/.test(rest) ? reference : (rest || '/');
};
// Walks parsed data (JSON-LD, any object or array) for the same absolute URLs.
//
// Iterative and depth-capped (S20). The recursive version was called from
// OUTSIDE the try that guards JSON.parse, so a deeply nested block threw an
// uncaught RangeError: a raw stack trace with no bad() message and no file
// name, and every invariant declared after the JSON-LD loop (API catalog,
// auth.md discovery, _headers overlap, _redirects syntax) never ran at all —
// one malformed block silently disabling four unrelated checks. Cycles are
// impossible because JSON.parse always returns a tree, so depth was the only
// hazard, and V8's parser is itself iterative: it hands back a 20000-deep
// object quite happily for the walk to overflow on.
const MAX_JSON_LD_DEPTH = 64;
/**
 * @param source File the JSON-LD block came from.
 * @param value Any node of the parsed tree; walked breadth-first.
 */
const checkSameOriginUrls = (source: string, value: unknown) => {
  const queue: Array<[unknown, number]> = [[value, 0]];
  for (let i = 0; i < queue.length; i += 1) {
    const [node, depth] = queue[i];
    if (typeof node === 'string') {
      const reference = sameOriginPath(node);
      if (reference !== undefined && reference !== '/') checkLocal(source, reference);
    } else if (node !== null && typeof node === 'object') {
      if (depth >= MAX_JSON_LD_DEPTH) {
        bad(`${source} nests more than ${MAX_JSON_LD_DEPTH} levels deep — no consumer reads structured data that deep and nothing hand-written comes near it, so the block is malformed and the rest of it was not walked`);
        return;
      }
      for (const item of Object.values(node)) queue.push([item, depth + 1]);
    }
  }
};
/**
 * Splits comments from markup in one left-to-right pass, as a browser reads
 * them: a comment ends at the first `-->`, and one that never ends takes the
 * rest of the document with it. One pass on purpose — a second would delete
 * markup a browser renders (S55).
 */
const scanComments = (markup: string): { text: string, unterminated: boolean } => {
  let text = '';
  let position = 0;
  for (;;) {
    const open = markup.indexOf('<!--', position);
    if (open === -1) return { text: text + markup.slice(position), unterminated: false };
    text += markup.slice(position, open);
    const close = markup.indexOf('-->', open + 4);
    if (close === -1) return { text, unterminated: true };
    position = close + 3;
  }
};
/** HTML or XML with its comments removed: a tag quoted in one is prose. */
const withoutComments = (markup: string): string => scanComments(markup).text;
// Every check below that skips comments relies on that split being the one a
// browser makes. Where it might not be, the file fails here, once, rather than
// each check reading something other than the page.
for (const [file, markup] of [
  ['index.html', indexHtml],
  ['404.html', notFoundHtml],
  ['api/index.html', apiHtml],
  ...blogPages,
  ['sitemap.xml', sitemapXml],
]) {
  const { text, unterminated } = scanComments(markup);
  if (unterminated || text.includes('<!--')) {
    bad(`${file} has nested, overlapping or unterminated comment markers, which this check cannot read — rewrite the comment so that each <!-- has its own -->`);
  }
}
/** Every start tag outside a comment. A `>` in a quoted value does not end one. */
const startTags = (html: string): string[] =>
  [...withoutComments(html).matchAll(/<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi)].map(([tag]) => tag);
/**
 * The value of one attribute in a start tag, or undefined. Reads all three
 * spellings HTML allows — "double", 'single' and bare — and walks the tag one
 * attribute at a time, so text inside a quoted value is never taken for one.
 */
const attributeOf = (tag: string, name: string): string | undefined =>
  attributesOf(tag).find(([key]) => key === name)?.[1];
/** Every attribute in a start tag, name lower-cased, in order. */
const attributesOf = (tag: string): Array<[name: string, value: string | undefined]> => {
  const attributes = tag.replace(/^<[^\s/>]+/, '').matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g);
  return [...attributes].map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]);
};

// --- Inline scripts and styles run because the CSP carries their SHA-256, and
// for no other reason. An edit to one, down to a space, needs a new hash; a
// hash left behind keeps trusting code that is gone. So the hashes in _headers
// are compared to the pages in both directions, and the missing ones printed.
// No browser test would notice a stale one, and a missing one stops analytics
// or lays out a page wrong with nothing red.
/** The text of every inline `<name>` element outside a comment. */
const inlineBodies = (html: string, name: 'script' | 'style'): string[] => {
  const markup = withoutComments(html);
  const lower = markup.toLowerCase();
  const bodies: string[] = [];
  for (let at = lower.indexOf(`<${name}`); at !== -1; at = lower.indexOf(`<${name}`, at + 1)) {
    const open = markup.indexOf('>', at) + 1;
    const close = lower.indexOf(`</${name}`, open);
    if (open === 0 || close === -1) break;
    const tag = markup.slice(at, open);
    // CSP does not govern JSON-LD: it is data, and never runs.
    const isInlineCode = attributeOf(tag, 'src') === undefined && attributeOf(tag, 'type') !== 'application/ld+json';
    if (isInlineCode) bodies.push(markup.slice(open, close));
    at = close;
  }
  return bodies;
};
// Everything else these two may name. A list, and not a search for the values
// known to be bad: data:, https: or a hash of another length would each let in
// code nobody here wrote. A browser reads keywords in any case; this does not,
// so one in another case is refused too.
const CODE_SOURCES = {
  script: ["'self'", 'https://static.cloudflareinsights.com', 'https://*.googletagmanager.com'],
  style: ["'self'"],
};
const HTML_PAGES = [['index.html', indexHtml], ['404.html', notFoundHtml], ['api/index.html', apiHtml], ...blogPages];
for (const name of ['script', 'style'] as const) {
  const directive = `${name}-src`;
  const sources = headerCsp.get(directive) ?? [];
  const needed = new Set<string>();
  for (const [file, html] of HTML_PAGES) {
    for (const body of inlineBodies(html, name)) {
      const hash = `'sha256-${crypto.createHash('sha256').update(body).digest('base64')}'`;
      needed.add(hash);
      if (!sources.includes(hash)) {
        bad(`_headers CSP ${directive} is missing ${hash} — an inline <${name}> in ${file} is blocked in production without it. It starts: ${JSON.stringify(body.trim().slice(0, 60))}`);
      }
    }
  }
  for (const source of sources) {
    if (needed.has(source) || CODE_SOURCES[name].includes(source)) continue;
    if (source.startsWith("'sha256-")) {
      bad(`_headers CSP ${directive} lists ${source}, which matches no inline <${name}> on any page — remove it`);
    } else {
      bad(`_headers CSP ${directive} lists ${source} — inline code is allowed by hash alone (src/worker.mts adds the one nonce, new per response), and other files only from ${CODE_SOURCES[name].join(', ')}. For a new host, add it to CODE_SOURCES as well`);
    }
  }
  for (const override of [`${directive}-elem`, `${directive}-attr`]) {
    if (headerCsp.has(override)) {
      bad(`_headers CSP sets ${override}, which overrides ${directive} and so the hashes in it — remove it`);
    }
  }
}
// A hash covers an element, never an attribute, so these are dead in production.
for (const [file, html] of HTML_PAGES) {
  for (const tag of startTags(html)) {
    for (const [name] of attributesOf(tag)) {
      if (name === 'style' || name.startsWith('on')) {
        bad(`${file} has a ${name} attribute, which the CSP blocks: ${tag}`);
      }
    }
  }
}
// Each page with the path it is served at, which is what its relative
// references resolve against. 404.html is served for any missing path, at any
// depth, so it has no base of its own; the check after this loop holds it to
// references that need none.
for (const [file, html, base] of [
  ['index.html', indexHtml, '/'],
  ['404.html', notFoundHtml, '/'],
  ['api/index.html', apiHtml, '/api/'],
  ...blogPages,
]) {
  // content="" is prose far more often than a reference — the description, the
  // viewport, the CSP mirror — so only its same-origin absolute URLs count.
  // src/href keep taking relative values as well.
  for (const [, attribute, value] of html.matchAll(/(src|href|content)="([^"]+)"/g)) {
    const reference = sameOriginPath(value) ?? (attribute === 'content' ? undefined : value);
    if (reference === undefined || /^(https?:|mailto:|#|data:)/.test(reference) || reference === '/') continue;
    checkLocal(file, reference, base);
  }
}
// A link inside one page names an element on it. Only the blog has any, and
// rewording a heading there changes its id.
for (const [file, html] of blogPages) {
  const tags = startTags(html);
  const ids = tags.map((tag) => attributeOf(tag, 'id'));
  for (const tag of tags) {
    const href = attributeOf(tag, 'href');
    if (!href?.startsWith('#')) continue;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // A stray percent sign: a browser looks for the id as written.
    }
    if (!ids.includes(id)) {
      bad(`${file} links to ${href}, and nothing on the page has that id`);
    }
  }
}
// A relative reference on 404.html resolves against whatever URL was missing:
// href="static/css/home.css" loads at /gone and is itself a 404 at /a/b.
for (const tag of startTags(notFoundHtml)) {
  for (const attribute of ['src', 'href']) {
    const value = attributeOf(tag, attribute);
    if (value === undefined || /^(?:[a-z][a-z0-9+.-]*:|[\\/#])/i.test(value)) continue;
    bad(`404.html is served at any depth, so its ${attribute} ${JSON.stringify(value)} resolves against the missing URL and breaks below the root — write it root-relative, starting with /`);
  }
}
// Every page names the icon a phone uses for a saved page, and the not-found
// page says whose site it is: a visitor there may have seen nothing else of it.
for (const [file, html, line] of [
  ['index.html', indexHtml, '<link rel="apple-touch-icon" href="apple-touch-icon.png">'],
  ['404.html', notFoundHtml, '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'],
  ['api/index.html', apiHtml, '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'],
  ['404.html', notFoundHtml, '<a href="/">go to Jared Burrows\'s homepage</a>'],
]) {
  if (!withoutComments(html).includes(line)) bad(`${file} does not contain ${line}`);
}
for (const [, reference] of headers.matchAll(/Link:\s*<([^>]+)>/g)) {
  checkLocal('_headers Link', reference);
}

// --- Canonical URLs: every page that is meant to be indexed names itself,
// once, and says the same thing everywhere it says it. Cloudflare serves one
// file at several URLs — /api/, /api/index.html until the redirect, either
// with any query string — and the canonical is what tells a crawler those are
// one page; og:url is the same statement for link unfurlers, and sitemap.xml
// is the list of URLs the site asks to have crawled. /api/ was in the sitemap
// for three months with no canonical and no og:url at all. Three copies of one
// URL, hand-written in three places, so they are held to each other here.
//
// Comments come off first: index.html documents its head in HTML comments, and
// a tag quoted in one is prose about markup, not markup.
const ROUTED_PAGES: Array<[file: string, html: string, pathname: string]> = [
  ['index.html', indexHtml, '/'],
  ['api/index.html', apiHtml, '/api/'],
];
// The blog is indexed too, but no request for it runs the Worker, so the nonce
// check at the end of this file reads ROUTED_PAGES alone.
const INDEXABLE_PAGES = [...ROUTED_PAGES, ...blogPages];
const sitemapLocs = [...withoutComments(sitemapXml).matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, loc]) => loc.trim());
for (const [file, html, pathname] of INDEXABLE_PAGES) {
  const expected = `${SITE_ORIGIN}${pathname}`;
  const tags = startTags(html);
  const canonicals = tags
    .filter((tag) => /^<link\b/i.test(tag) && attributeOf(tag, 'rel')?.toLowerCase() === 'canonical')
    .map((tag) => attributeOf(tag, 'href'));
  if (canonicals.length !== 1) {
    bad(`${file} has ${canonicals.length} <link rel="canonical"> elements — it needs exactly one, naming ${expected}, or a crawler is left to guess which of the URLs this file answers at is the page`);
  } else if (canonicals[0] !== expected) {
    bad(`${file} canonical is ${JSON.stringify(canonicals[0])}, but the page is served at ${expected} — it would tell crawlers to index a different URL in its place`);
  }
  const ogUrls = tags
    .filter((tag) => /^<meta\b/i.test(tag) && attributeOf(tag, 'property')?.toLowerCase() === 'og:url')
    .map((tag) => attributeOf(tag, 'content'));
  if (ogUrls.length !== 1) {
    bad(`${file} has ${ogUrls.length} og:url meta elements — it needs exactly one, naming ${expected}, so a shared link unfurls as this page`);
  } else if (ogUrls[0] !== expected) {
    bad(`${file} og:url is ${JSON.stringify(ogUrls[0])}, but its canonical URL is ${expected} — a shared link would unfurl as a different page`);
  }
  // X's own copies of the same two facts. /api/ shipped without either.
  for (const [name, value] of [['twitter:url', expected], ['twitter:domain', new URL(SITE_ORIGIN).host]]) {
    const values = tags
      .filter((tag) => /^<meta\b/i.test(tag) && attributeOf(tag, 'name')?.toLowerCase() === name)
      .map((tag) => attributeOf(tag, 'content'));
    if (values.length !== 1 || values[0] !== value) {
      bad(`${file} ${name} is ${JSON.stringify(values)} — it needs exactly one, saying ${value}`);
    }
  }
  if (!sitemapLocs.includes(expected)) {
    bad(`sitemap.xml does not list ${expected} — ${file} declares itself canonical there, and the sitemap is how a crawler is asked to fetch it`);
  }
}
for (const loc of sitemapLocs) {
  if (!INDEXABLE_PAGES.some(([, , pathname]) => loc === `${SITE_ORIGIN}${pathname}`)) {
    bad(`sitemap.xml lists ${loc}, which is not the canonical URL of any page checked here — add the page to ROUTED_PAGES in validate-site.ts, or drop the entry`);
  }
}

// --- The link-preview image is what its tags say it is. og:image:width and
// og:image:height exist so a scraper can lay a preview out before it has
// fetched the image, which means a wrong pair is believed; twitter:image is
// the same picture for the one consumer that reads its own tag first; and
// summary_large_image is a wide layout, so an image that is not wide gets
// cropped or demoted to the small card. All of it is hand-written next to a
// binary nobody opens, so the file is measured here instead.
for (const [file, html, pathname] of INDEXABLE_PAGES) {
  const metaTags = startTags(html).filter((tag) => /^<meta\b/i.test(tag));
  const metaContent = (attribute: string, name: string): string | undefined => {
    const tag = metaTags.find((candidate) => attributeOf(candidate, attribute)?.toLowerCase() === name);
    return tag === undefined ? undefined : attributeOf(tag, 'content');
  };
  const image = metaContent('property', 'og:image');
  if (image === undefined) {
    bad(`${file} has no og:image — a shared link to ${SITE_ORIGIN}${pathname} previews with no picture`);
    continue;
  }
  if (metaContent('name', 'twitter:image') !== image) {
    bad(`${file} twitter:image is not its og:image — one picture is named in two tags and they disagree\n      og:image:      ${image}\n      twitter:image: ${metaContent('name', 'twitter:image')}`);
  }
  // Measured or reported, never skipped: the reference check above passes over
  // an off-origin URL, and it takes a directory for a file (S51).
  const reference = sameOriginPath(image);
  if (reference === undefined) {
    bad(`${file} og:image is ${image}, which is not an absolute URL on ${SITE_ORIGIN} — a scraper needs an absolute URL, and this check can only measure a file in this tree`);
    continue;
  }
  const resolved = resolveLocal(reference);
  if ('problem' in resolved) {
    bad(`${file} og:image is ${image}, ${resolved.problem}`);
    continue;
  }
  const { target } = resolved;
  const name = path.relative(root, target);
  let size;
  // statSync belongs in here too: throwIfNoEntry covers a missing file only,
  // and a null byte, an over-long name or a symlink loop still throws (S53).
  try {
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
      bad(`${file} og:image is ${image}, which is not a file this site serves — a shared link would preview with no picture`);
      continue;
    }
    size = imageSize(target);
  } catch (error) {
    bad(`${file} og:image is ${image}, which could not be read: ${messageOf(error)}`);
    continue;
  }
  if (!size) {
    bad(`${file} og:image is ${image}, but ${name} is not a PNG or JPEG this check can measure — a link preview needs a raster image`);
    continue;
  }
  const declared = `${metaContent('property', 'og:image:width')}×${metaContent('property', 'og:image:height')}`;
  if (declared !== `${size.width}×${size.height}`) {
    bad(`${file} declares og:image as ${declared}, but ${name} is ${size.width}×${size.height} — a scraper lays the preview out from the declared size before it fetches the image`);
  }
  if (metaContent('name', 'twitter:card') === 'summary_large_image' && size.width < size.height * 1.5) {
    bad(`${file} asks for summary_large_image, but ${name} is ${size.width}×${size.height} — the large card is a wide frame (about 1.91:1), so this image would be cropped to fit or shown as the small card instead`);
  }
}

// --- JSON-LD: structured data no browser renders and vnu does not read (it
// validates the script element, never its contents), so a break shows up
// nowhere until the search result quietly loses its rich data. One trailing
// comma and a search engine drops the entire block; an @context that does not
// name schema.org leaves every field in it unrecognized vocabulary.
// Same-origin URLs inside a block are references like any other — the image
// field carries the same absolute avatar URL the meta tags do, and a rename
// has to move all of them together.
//
// Every block is parsed and reported on its own: a page may carry more than
// one (the Person entity, plus a WebSite block for the site name beside it),
// and a check that stopped at the first match would cover the second never at
// all. Everything below reads the PARSED object, never the file text — the
// blocks sit next to HTML comments documenting what was deliberately left out,
// so `grep SearchAction index.html` prints 1 on a page whose JSON-LD contains
// no such thing, and an invariant written as a text search would fire on the
// comment.
//
// @context is matched by URL host, not by substring: 'https://schema.org.org'
// and 'https://schema.org.example.com' both contain the string and both mean
// nothing to a consumer, so both have to fail here.
/** @param context The @context value, string or array. */
const namesSchemaOrg = (context: unknown) => [context].flat().some((value) => {
  if (typeof value !== 'string') return false;
  try {
    return ['schema.org', 'www.schema.org'].includes(new URL(value).host);
  } catch {
    return false;
  }
});
// The block match below stops at a literal `</script>`, but the HTML tokenizer
// ends script data at `</script` followed by a space, tab, LF, FF, `/` or `>`
// — so a JSON string containing `</script  >` closes the element in every
// browser and scraper while this file reads straight past it, parses the whole
// body as valid JSON and reports nothing (S19). What follows the breakout
// lands in the page as markup, where only the CSP's hashes stand in its way.
// Rejecting the sequence is also what makes the simpler match EXACT rather
// than merely tolerable: a body containing no `</script` + terminator ends
// where the browser ends it, so the bytes validated here are the bytes
// consumed there, and widening the regex instead would only have turned a
// breakout into a confusing "not valid JSON" on a truncated body.
//
// The comment markers are rejected for related reasons, and each is a distinct
// tokenizer state rather than one rule repeated:
// - `<!--` is the only entry into script-data-escaped state, and from there a
//   nested `<script` reaches script-data-DOUBLE-escaped state, where
//   `</script>` stops ending the element at all. Rejecting the entry closes
//   that whole family, including the abrupt-close forms `<!-->` and `<!--->`,
//   which contain it.
// - `-->` leaves script-data-escaped state again (escaped-dash-dash, then
//   `>`), and ends an HTML comment.
// - `--!>` does NOT leave script data escaped state — `!` is "anything else"
//   there — but the comment-end-BANG state makes it a comment terminator just
//   like `-->`, and these blocks are written BETWEEN HTML comments. A filter
//   that knows only `-->` is incomplete about the comment family in precisely
//   the way this guard exists to stop being incomplete about the script family
//   (CodeQL js/bad-tag-filter, alert 8 on PR #147).
// Hand-written JSON-LD needs none of them: `<\/script` is the same string
// after JSON unescaping and no tokenizer can see it.
const SCRIPT_BREAKOUT = /<\/script[\s/>]|<!--|--!?>/i;
/** The nodes of the homepage's JSON-LD @graph, for the entity checks below. */
const homepageEntities: any[] = [];
for (const [file, html] of [['index.html', indexHtml], ['404.html', notFoundHtml], ...blogPages]) {
  const blocks = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  blocks.forEach(([, body], index) => {
    const name = `${file} JSON-LD block ${index + 1}`;
    if (SCRIPT_BREAKOUT.test(body)) {
      bad(`${name} contains a sequence that ends the script element early — \`</script\` followed by whitespace, \`/\` or \`>\`, or an HTML comment marker — so a browser stops reading JSON there and parses the rest as markup; write \`<\\/script\` inside the JSON string instead, which unescapes to the same text`);
      return;
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch (error) {
      bad(`${name} is not valid JSON: ${messageOf(error)} — search engines drop the whole block, and the page still looks perfect`);
      return;
    }
    // Everything past the parse runs inside a try as well: four more
    // invariants are declared after this loop (API catalog, auth.md discovery,
    // _headers overlap, _redirects syntax) and a throw here would skip every
    // one of them, with a stack trace instead of a message naming the file
    // (S20). The walk is bounded now, so this is the backstop that keeps that
    // class of failure per-block rather than fatal, not a live path.
    try {
      for (const node of Array.isArray(data) ? data : [data]) {
        if (!namesSchemaOrg(node?.['@context'])) {
          bad(`${name} has @context ${JSON.stringify(node?.['@context'] ?? null)} — it must resolve to the schema.org host (a lookalike like schema.org.org parses fine and means nothing) or every field in the block is unrecognized vocabulary`);
        }
      }
      checkSameOriginUrls(name, data);
      if (file === 'index.html' && Array.isArray(data?.['@graph'])) homepageEntities.push(...data['@graph']);
    } catch (error) {
      bad(`${name} could not be validated: ${messageOf(error)}`);
    }
  });
}

// --- RFC 9727 API catalog. The catalog, api/openapi.json and api/talks.json
// restate facts that live elsewhere, and nothing at runtime notices when one
// drifts: a stale talks.json serves last year's talks forever, and a catalog
// href to a renamed file is a 404 that an agent hits before any human does.
/** @returns Parsed tree, or null when unreadable. */
const parseJson = (name: string): any => {
  try {
    return JSON.parse(read(name));
  } catch (error) {
    bad(`${name} is not valid JSON: ${messageOf(error)}`);
    return undefined;
  }
};

// talks.js is the file a contributor edits (README: "add one entry to
// talks.js"); api/talks.json is the copy the API serves. talks.js assigns to
// window and loads under Node, which is how validate-talks.ts reads it too, so
// this compares parsed data rather than text — reformatting is not drift.
let talksFromJs: any;
try {
  // Same trick validate-talks.ts uses: talks.js is a browser script that
  // assigns to `window`, so running it under Node means providing one.
  (global as any).window = {};
  require(path.join(root, 'static/js/talks.js'));
  talksFromJs = (global as any).window.TALKS;
} catch (error) {
  bad(`static/js/talks.js failed to load: ${messageOf(error)}`);
}
const talksJson = parseJson('api/talks.json');
if (talksFromJs && talksJson && !isDeepStrictEqual(talksJson.talks, talksFromJs)) {
  bad('api/talks.json is out of sync with static/js/talks.js — the homepage and the API would disagree about the talks');
}

// --- Talks in the markup. index.html carries every talk as HTML, so a reader
// without JavaScript and a crawler that runs none find the list in the page.
// It is hand-written like the rest of index.html — tsc is the only thing in
// this repo that writes a served file — which makes it one more copy of the
// talks, and it is kept honest the way api/talks.json and index.md are: by
// checking it against talks.js here. The check renders talks.js the one
// canonical way and requires those bytes in the page. Byte for byte, not
// parsed and compared: a comparison that tolerates differences has to decide
// which differences matter, and that is the kind of check this file has lost
// with before. The cost is that the formatting is frozen. The failure prints
// the block to paste, so the cost is one paste per talk.
//
// home.js reads this markup too, and nothing else: data-youtube and
// data-speakerdeck are the ids it builds the players from on first expand, and
// .tt is the title it labels them with. The <noscript> line carries the same
// two destinations as plain links, for a browser that will never run it. Each
// is named after its talk: three links called "Slides" are indistinguishable
// in a screen reader's link list. The venue is part of the name because two
// talks share a title.
//
// Each row is a heading: a screen reader can move from talk to talk by heading,
// and the page's outline lists the talks under "Presentations". What it holds
// here is a span, because nothing can operate a button until home.js runs.
// home.js replaces the span with one, which is the usual accordion pattern.
//
// A row is named by its content — date, title, venue — and the whitespace
// between those elements is what keeps a screen reader from running them
// together. The toggle glyph is aria-hidden: aria-expanded already says open
// or closed, and "plus" on the end of every name says it again.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (text: string) => escapeText(text).replace(/"/g, '&quot;');
/** @param name Accessible name, when the visible label is not enough. */
const externalLink = (href: string, label: string, name?: string) =>
  `<a href="${escapeAttribute(href)}" target="_blank" rel="noopener" aria-describedby="new-tab"${name === undefined ? '' : ` aria-label="${escapeAttribute(name)}"`}>${escapeText(label)} ↗</a>`;
/** One talk as the lines of its element, indented from its own start tag. */
const renderTalk = (talk: Talk): string[] => {
  const [year, month] = talk.date.split('-');
  const embedIds = [
    ...(talk.youtube ? [` data-youtube="${escapeAttribute(talk.youtube)}"`] : []),
    ...(talk.speakerdeck ? [` data-speakerdeck="${escapeAttribute(talk.speakerdeck)}"`] : []),
  ].join('');
  const embedLink = (href: string, label: string) => externalLink(href, label, `${label}: ${talk.title}, ${talk.where}`);
  const withoutScript = [
    ...(talk.youtube ? [embedLink(`https://www.youtube.com/watch?v=${talk.youtube}`, 'Video')] : []),
    ...(talk.speakerdeck ? [embedLink(`https://speakerdeck.com/player/${talk.speakerdeck}`, 'Slides')] : []),
  ];
  return [
    `<div class="talk"${embedIds}>`,
    '  <h3>',
    '    <span class="talk-row">',
    `      <time class="dt" datetime="${escapeAttribute(talk.date)}">${MONTHS[Number(month) - 1]} ${year}</time>`,
    `      <span class="tt">${escapeText(talk.title)}</span>`,
    `      <span class="vn">${escapeText(talk.where)}</span>`,
    '      <span class="tg" aria-hidden="true">+</span>',
    '    </span>',
    '  </h3>',
    '  <div class="talk-panel">',
    '    <div class="talk-inner">',
    '      <div class="talk-body">',
    ...(talk.description ?? []).map((text) => `        <p>${escapeText(text)}</p>`),
    ...(talk.link
      ? [`        <p class="talk-meta">${externalLink(talk.link, `${talk.where}${talk.location ? ` · ${talk.location}` : ''}`)}</p>`]
      : []),
    ...(withoutScript.length > 0
      ? [`        <noscript><p class="talk-meta">${withoutScript.join(' · ')}</p></noscript>`]
      : []),
    '      </div>',
    '    </div>',
    '  </div>',
    '</div>',
  ];
};
// Where <div id="talks-list"> sits in index.html. Newest first, as the page
// has always listed them: dates are zero-padded (validate-talks.ts), so they
// sort as strings, and the sort is stable, so same-day talks keep file order.
const TALKS_LIST_INDENT = ' '.repeat(8);
const newestFirst = (talks: Talk[]): Talk[] => [...talks].sort((a, b) => b.date.localeCompare(a.date));
const renderTalksList = (talks: Talk[]): string => [
  '<div id="talks-list">',
  ...newestFirst(talks).flatMap(renderTalk).map((line) => `  ${line}`),
  '</div>',
].map((line) => `${TALKS_LIST_INDENT}${line}`).join('\n');

if (Array.isArray(talksFromJs)) {
  let rendered: string | undefined;
  try {
    rendered = renderTalksList(talksFromJs);
  } catch (error) {
    // A malformed entry is validate-talks.ts's to describe; this only has to
    // not take every check below down with it.
    bad(`static/js/talks.js could not be rendered as markup: ${messageOf(error)} — node .github/validate-talks.ts says which entry is malformed`);
  }
  // Comments come off once, for both checks below: a list quoted in one is
  // documentation, so it neither counts as rows nor vouches for the live list.
  const liveHtml = withoutComments(indexHtml);
  if (rendered !== undefined && !liveHtml.includes(rendered)) {
    bad(`index.html: the talks list is not what static/js/talks.js renders to — a reader without JavaScript, and every crawler that runs none, would be shown different talks from the ones the site publishes. Replace the whole <div id="talks-list"> element in index.html with exactly this:\n${rendered}`);
  }
  // The block above being present does not make it the only one: a stray .talk
  // anywhere on the page is a talk the site does not publish. home.js looks
  // only inside #talks-list, so one outside it would not even open.
  const rows = startTags(liveHtml).filter((tag) => attributeOf(tag, 'class')?.split(/\s+/).includes('talk')).length;
  if (rows !== talksFromJs.length) {
    bad(`index.html has ${rows} elements with class="talk", but static/js/talks.js has ${talksFromJs.length} talks — the page would show a talk the site does not publish, or miss one it does`);
  }
}

// --- The homepage's structured data is one @graph: the person, the site, the
// page and the slide decks. What ties them together is an @id written out by
// hand in each: a typo in one is still valid JSON-LD that quietly describes a
// second, unrelated person. So each link is compared to the one spelling. They
// are looked for in @graph alone, because nothing promises that a consumer
// follows an @id from one script block into another.
const PERSON_ID = `${SITE_ORIGIN}/#person`;
const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
for (const [type, member, expected] of [
  ['Person', '@id', PERSON_ID],
  ['WebSite', '@id', WEBSITE_ID],
  ['WebSite', 'publisher', { '@id': PERSON_ID }],
  ['ProfilePage', 'mainEntity', { '@id': PERSON_ID }],
  ['ProfilePage', 'isPartOf', { '@id': WEBSITE_ID }],
] as const) {
  const nodes = homepageEntities.filter((node) => node?.['@type'] === type);
  if (!nodes.some((node) => isDeepStrictEqual(node[member], expected))) {
    bad(`index.html JSON-LD has no ${type} whose ${member} is ${JSON.stringify(expected)} — the Person, WebSite, ProfilePage and slide decks are linked by @id inside one @graph, and a missing or misspelled one leaves them describing unrelated things`);
  }
}
// The full name, for a search that uses it. It is in no visible text, so this is
// the only thing that would notice it go.
const FULL_NAME = 'Jared Scott Burrows';
if (!homepageEntities.some((node) => node?.['@type'] === 'Person' && node.alternateName === FULL_NAME)) {
  bad(`index.html JSON-LD has no Person whose alternateName is ${JSON.stringify(FULL_NAME)}`);
}
// Each deck's public page on Speaker Deck, by the id talks.ts records. The page
// is what a search result should open; /player/ is the bare embed. A page's
// address is made from the deck's title there, so it cannot be worked out from
// the id: a new deck needs a line here.
const DECK_PAGES: Record<string, string> = {
  '0ed2bc571973430abe73af6c1d82e7cf': 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gdg-san-francisco-meetup',
  f87003a516e24a9fb11fcc119e535450: 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gradle-summit-2017',
  '4206b3835eb141ba84cb91cb95cef7f6': 'https://speakerdeck.com/jaredsburrows/make-your-build-great-again-droidconsf-2017',
};
// The talks once more, as the documents they left behind: one node per slide
// deck, so a deck shown at two conferences would be one document, described by
// its newest talk. Two decks can have one title: only the id tells them apart. Not Event: that markup is for events the public can still book,
// each on a page of its own, and these are past. Dates and venues stay in the
// page. There is no datePublished because no file here records when a deck was
// uploaded; the date of the talk is not that.
const slideDecks = (talks: Talk[]) => {
  const decks = new Map<string, Talk>();
  for (const talk of newestFirst(talks)) {
    if (talk.speakerdeck && !decks.has(talk.speakerdeck)) decks.set(talk.speakerdeck, talk);
  }
  return [...decks].map(([id, talk]) => ({
    '@type': 'PresentationDigitalDocument',
    '@id': `${SITE_ORIGIN}/#slides-${id}`,
    name: talk.title,
    ...(talk.description ? { abstract: talk.description.join(' ') } : {}),
    url: DECK_PAGES[id],
    author: { '@id': PERSON_ID },
  }));
};
/** JSON to paste into the page: with < and > escaped, no text in it can end the script element. */
const pageJson = (value: unknown, indent?: number) => JSON.stringify(value, null, indent).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
/** Nodes as they are written in the @graph. */
const graphBlock = (nodes: object[]) =>
  nodes.map((node) => pageJson(node, 2).replace(/^/gm, ' '.repeat(10))).join(',\n');
if (Array.isArray(talksFromJs)) {
  const decks = slideDecks(talksFromJs);
  const unlisted = talksFromJs.filter((talk) => talk.speakerdeck && !DECK_PAGES[talk.speakerdeck]);
  for (const talk of unlisted) {
    bad(`.github/validate-site.ts: DECK_PAGES has no page for the slide deck ${talk.speakerdeck} of ${JSON.stringify(talk.title)} — add its public https://speakerdeck.com/jaredsburrows/... address there, then run this again for the JSON-LD to paste`);
  }
  // Without every page there is no right block to print.
  if (unlisted.length === 0 && !isDeepStrictEqual(homepageEntities.filter((node) => node?.['@type'] === 'PresentationDigitalDocument'), decks)) {
    bad(`index.html: the slide decks in the JSON-LD @graph are not what static/js/talks.js renders to — a search engine would be told about different talks from the ones on the page. Replace the PresentationDigitalDocument nodes with exactly this:\n${graphBlock(decks)}`);
  }
}

const catalog = parseJson('.well-known/api-catalog');
if (catalog && !Array.isArray(catalog.linkset)) {
  bad('.well-known/api-catalog has no linkset array (RFC 9727 Section 4.2)');
} else if (catalog) {
  catalog.linkset.forEach((entry: any, index: number) => {
    const name = `.well-known/api-catalog entry ${index + 1}`;
    if (typeof entry.anchor !== 'string' || !entry.anchor.startsWith('https://')) {
      bad(`${name} has no anchor — nothing says which API its links describe`);
    }
    // Only hrefs are checked against the tree: they are what a client fetches,
    // while an anchor is a link context and need not be retrievable.
    for (const [relation, links] of Object.entries(entry)) {
      if (relation === 'anchor' || !Array.isArray(links)) continue;
      for (const link of links) {
        if (typeof link?.href !== 'string') {
          bad(`${name} has a ${relation} link with no href`);
        } else {
          const reference = sameOriginPath(link.href);
          if (reference !== undefined) checkLocal(name, reference);
        }
      }
    }
  });
}

// RFC 9727 Section 6.2 makes application/linkset+json a MUST, and the
// well-known URI has no extension for Cloudflare to infer a type from — the
// _headers rule is the only thing standing between it and the wrong type.
const headerRuleValues = (pattern: string) => {
  const lines = headers.split('\n');
  const start = lines.findIndex((line) => /^\S/.test(line) && line.trim() === pattern);
  if (start === -1) return undefined;
  const values = [];
  for (let i = start + 1; i < lines.length && !/^\S/.test(lines[i]); i += 1) {
    if (lines[i].trim() !== '') values.push(lines[i].trim());
  }
  return values;
};
const catalogRule = headerRuleValues('/.well-known/api-catalog');
if (!catalogRule) {
  bad('_headers has no /.well-known/api-catalog rule, so the catalog is not served as application/linkset+json');
} else if (!catalogRule.some((line) => /^Content-Type:\s*application\/linkset\+json\b/i.test(line))) {
  bad('_headers does not set Content-Type: application/linkset+json on /.well-known/api-catalog (RFC 9727 Section 6.2 makes it a MUST)');
}

// Every path the description advertises must have a file behind it, or the
// OpenAPI document promises an endpoint that 404s.
const openapi = parseJson('api/openapi.json');
for (const endpoint of Object.keys(openapi?.paths ?? {})) {
  if (!fs.existsSync(path.join(root, endpoint.replace(/^\//, '')))) {
    bad(`api/openapi.json describes ${endpoint} but no file serves it`);
  }
}

// --- ARD capability manifest. Published at two well-known paths because the
// spec renamed the file between revisions: /.well-known/ard.json is the v0.91
// primary and /.well-known/ai-catalog.json the predecessor that today's
// scanners still probe. Same blind spot as the API catalog above, one step
// worse: no page renders a manifest, nothing at runtime reads one, and the two
// copies are kept in step by hand — so drift and dead URLs are invisible until
// an agent fetches a capability this site does not actually serve, which is a
// worse outcome than publishing no manifest at all.
const ARD_PATHS = ['.well-known/ai-catalog.json', '.well-known/ard.json'];
// The authentication policy's entry in that manifest. It is the one question an
// agent has to answer before it calls anything else here, and a prose link in
// llms.txt is not a machine-readable answer: a client that reads the manifest
// rather than crawling the site never reaches it.
const AUTH_CATALOG_ID = 'urn:air:jaredsburrows.com:policy:auth';
const AUTH_MD_PATH = '/auth.md';
const ardText = new Map();
for (const name of ARD_PATHS) {
  try {
    ardText.set(name, read(name));
  } catch (error) {
    bad(`${name} is missing — the ARD manifest is published at both well-known paths (${messageOf(error)})`);
  }
}

// Byte equality, not deep equality: the two files are a copy, and the whole
// point of the pair is that an agent gets the same bytes whichever path its
// spec revision tells it to try.
const [aiCatalogPath, ardPath] = ARD_PATHS;
if (ardText.size === ARD_PATHS.length && ardText.get(aiCatalogPath) !== ardText.get(ardPath)) {
  bad(`${aiCatalogPath} and ${ardPath} are not byte-identical — edit ${aiCatalogPath} and copy it to ${ardPath} in the same commit`);
}

// Both files are parsed, not just one. Byte equality alone would happily pass a
// pair that is identically broken.
for (const name of ARD_PATHS) {
  if (!ardText.has(name)) continue;
  const manifest = parseJson(name);
  if (!manifest) continue;
  if (!Array.isArray(manifest.entries)) {
    bad(`${name} has no entries array, so it advertises no capability at all`);
    continue;
  }
  manifest.entries.forEach((entry: any, index: number) => {
    const label = `${name} entry ${index + 1}`;
    // ARD Section 4.3: an entry either points at a resource or inlines it —
    // never both (which one is authoritative?) and never neither (an entry
    // that resolves to nothing).
    const hasUrl = typeof entry.url === 'string';
    const hasData = entry.data !== undefined;
    if (hasUrl === hasData) {
      bad(`${label} must have exactly one of url or data (ARD Section 4.3) but has ${hasUrl ? 'both' : 'neither'}`);
    }
    // Same rule as the catalog hrefs: only same-origin URLs can be checked
    // against this tree, and only they are ours to keep honest.
    const reference = hasUrl ? sameOriginPath(entry.url) : undefined;
    if (reference !== undefined) checkLocal(label, reference);
  });

  // Checked per file rather than once, for the same reason the parse is: byte
  // equality would happily pass a pair that had both lost the entry.
  const authEntry = manifest.entries.find((entry: any) => entry.identifier === AUTH_CATALOG_ID);
  if (!authEntry) {
    bad(`${name} has no ${AUTH_CATALOG_ID} entry — the authentication policy is then discoverable only by crawling prose, and an agent that reads this manifest instead never learns whether it needs a credential`);
  } else if (sameOriginPath(authEntry.url ?? '') !== AUTH_MD_PATH) {
    bad(`${name}'s ${AUTH_CATALOG_ID} entry points at ${JSON.stringify(authEntry.url)} rather than ${AUTH_MD_PATH}`);
  }
}

// robots.txt Agentmap: the third route to the same manifest, and the one with
// no safety net anywhere else. Conforming robots parsers ignore directives they
// do not recognise, so a typo here costs nothing a crawler would ever report.
for (const [, declared] of robotsTxt.matchAll(/^[ \t]*Agentmap:[ \t]*(\S+)[ \t]*$/gim)) {
  const reference = sameOriginPath(declared);
  if (reference !== undefined) checkLocal('robots.txt Agentmap', reference);
}

// --- MCP server card. One document published at three paths, advertising a
// server that lives in src/mcp.mts, discovered through a manifest entry in a
// fourth file. Four things that must agree and nothing at runtime that
// notices when they stop: a card naming a tool the server dropped sends an
// agent to call something that errors, and a stale endpoint sends it nowhere
// at all. Worse than publishing no card, because a card invites the attempt.
const MCP_CATALOG_ID = 'urn:air:jaredsburrows.com:mcp:talks';
const CARD_PATHS = [
  'mcp/server-card',
  '.well-known/mcp/server-card.json',
  '.well-known/mcp.json',
];
const CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
const CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const MCP_ENDPOINT = 'https://jaredsburrows.com/mcp';

const cardText = new Map();
for (const name of CARD_PATHS) {
  try {
    cardText.set(name, read(name));
  } catch (error) {
    bad(`${name} is missing — the server card is published at all three paths (${messageOf(error)})`);
  }
}

// Byte equality, like the ARD pair above and for the same reason: the copies
// exist so an agent gets the same bytes whichever path its spec revision
// tells it to try.
const [canonicalCard] = CARD_PATHS;
for (const name of CARD_PATHS.slice(1)) {
  if (cardText.has(name) && cardText.has(canonicalCard) && cardText.get(name) !== cardText.get(canonicalCard)) {
    bad(`${name} and ${canonicalCard} are not byte-identical — edit ${canonicalCard} and copy it to the other paths in the same commit`);
  }
}

// The server is the source of truth for its own identity and tool list; the
// card only restates it. Read the module's text rather than importing it:
// validate-site.ts is CommonJS and mcp.mts is TypeScript ESM — require() cannot
// load it, and this file is checked by tsc but never compiled. A regex over
// the exported constants is enough to catch the drift this guards against.
const mcpSource = (() => {
  try {
    return read('src/mcp.mts');
  } catch (error) {
    bad(`src/mcp.mts is missing, but the server card advertises it (${messageOf(error)})`);
    return '';
  }
})();
const constantIn = (name: string): string | undefined => new RegExp(`export const ${name} = '([^']+)'`).exec(mcpSource)?.[1];
const serverVersion = constantIn('SERVER_VERSION');
const serverName = constantIn('SERVER_NAME');
const protocolVersion = constantIn('PROTOCOL_VERSION');
const exportedTools = [...mcpSource.matchAll(/^\s{4}name: '([a-z_]+)',$/gm)].map((match) => match[1]);

if (cardText.has(canonicalCard)) {
  const card = parseJson(canonicalCard);
  if (card) {
    if (card.$schema !== CARD_SCHEMA) {
      bad(`${canonicalCard} has $schema ${JSON.stringify(card.$schema)}, but the SEP-2127 schema pins it to ${CARD_SCHEMA}`);
    }
    if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(card.name ?? '')) {
      bad(`${canonicalCard} name ${JSON.stringify(card.name)} is not reverse-DNS with exactly one slash, which the card schema requires`);
    }
    const remote = card.remotes?.[0];
    if (remote?.url !== MCP_ENDPOINT) {
      bad(`${canonicalCard} remotes[0].url is ${JSON.stringify(remote?.url)} but the Worker serves ${MCP_ENDPOINT}`);
    }
    if (card.endpoint !== remote?.url) {
      bad(`${canonicalCard} endpoint ${JSON.stringify(card.endpoint)} disagrees with remotes[0].url ${JSON.stringify(remote?.url)} — the two shapes must state the same endpoint`);
    }
    if (protocolVersion && !remote?.supportedProtocolVersions?.includes(protocolVersion)) {
      bad(`${canonicalCard} does not list ${protocolVersion}, the only revision src/mcp.mts implements`);
    }
    if (serverName && card.name !== serverName) {
      bad(`${canonicalCard} name ${JSON.stringify(card.name)} disagrees with SERVER_NAME in src/mcp.mts`);
    }
    if (serverVersion && card.version !== serverVersion) {
      bad(`${canonicalCard} version ${JSON.stringify(card.version)} disagrees with SERVER_VERSION in src/mcp.mts`);
    }
    if (serverVersion && card.serverInfo?.version !== card.version) {
      bad(`${canonicalCard} serverInfo.version disagrees with its own version field`);
    }
    // The tool list is the claim most likely to rot: tools get added and
    // renamed in mcp.mts, and nothing but this line notices the card did not
    // follow.
    const claimed = card.capabilities?.tools ?? [];
    if (exportedTools.length > 0) {
      for (const tool of claimed) {
        if (!exportedTools.includes(tool)) {
          bad(`${canonicalCard} advertises a tool ${JSON.stringify(tool)} that src/mcp.mts does not export`);
        }
      }
      for (const tool of exportedTools) {
        if (!claimed.includes(tool)) {
          bad(`src/mcp.mts exports a tool ${JSON.stringify(tool)} that ${canonicalCard} does not advertise`);
        }
      }
    }
  }
}

// The canonical path has no extension, so Cloudflare infers no type for it at
// all — the rule is the only thing between the card and a typeless response.
// The two .json copies would be served as application/json without a rule,
// which is wrong but not silent, so all three are checked the same way.
for (const name of CARD_PATHS) {
  const rule = headerRuleValues(`/${name}`);
  if (!rule) {
    bad(`_headers has no /${name} rule, so the card is not served as ${CARD_MEDIA_TYPE}`);
    continue;
  }
  if (!rule.some((line) => new RegExp(`^Content-Type:\\s*${CARD_MEDIA_TYPE.replace('+', '\\+')}\\b`, 'i').test(line))) {
    bad(`_headers does not set Content-Type: ${CARD_MEDIA_TYPE} on /${name}`);
  }
  if (!rule.some((line) => /^Access-Control-Allow-Origin:\s*\*/i.test(line))) {
    bad(`_headers does not set Access-Control-Allow-Origin on /${name}, which hosted card endpoints MUST do so browser agents can read them`);
  }
}

// The manifest entry is how SEP-2127 says a client finds the card at all. The
// ARD loop above already checks that its url resolves to a file in this tree;
// what it cannot know is that this particular entry must be typed as a server
// card. A wrong media type here means a client scanning the manifest for cards
// skips the entry entirely, and the card may as well not be published.
for (const name of ARD_PATHS) {
  const manifest = ardText.has(name) ? parseJson(name) : undefined;
  const entry = manifest?.entries?.find((candidate: { identifier?: string }) => candidate.identifier === MCP_CATALOG_ID);
  if (!entry) {
    bad(`${name} has no ${MCP_CATALOG_ID} entry, so nothing points a client at the server card`);
    continue;
  }
  if (entry.type !== CARD_MEDIA_TYPE) {
    bad(`${name} types ${MCP_CATALOG_ID} as ${JSON.stringify(entry.type)}; SEP-2127 requires ${CARD_MEDIA_TYPE}`);
  }
  if (entry.url !== `${MCP_ENDPOINT}/server-card`) {
    bad(`${name} points ${MCP_CATALOG_ID} at ${JSON.stringify(entry.url)} rather than the canonical card at ${MCP_ENDPOINT}/server-card`);
  }
}

// Redirects fire ahead of the Worker, so a rule matching /mcp would shadow the
// endpoint entirely and the card would advertise a 302. `redirects` is already
// read at the top of this file (line 49) for the _redirects syntax check.
for (const line of redirects.split('\n')) {
  const [from] = line.trim().split(/\s+/);
  if (from === '/mcp' || from === '/mcp/') {
    bad(`_redirects sends ${from} elsewhere, which would shadow the MCP endpoint the server card advertises`);
  }
}

// --- Agent Skills discovery index (Agent Skills Discovery RFC v0.2.0). The
// index at /.well-known/agent-skills/index.json lists each skill this origin
// publishes, with a SHA-256 of the file it points at, and the RFC makes
// verifying that digest a client MUST: on a mismatch the skill is rejected
// outright. So this is the one discovery document here that an edit to ANOTHER
// file breaks. Reword one sentence of a SKILL.md and the digest beside it is
// wrong, the JSON is still valid, nothing renders either file, and every
// conforming client silently stops loading the skill. A hand-copied hash is a
// second copy of the file's contents, and a second copy only stays true if
// something recomputes it — this does.
//
// The skill restates facts the rest of the tree owns (the tool names and the
// protocol revision in src/mcp.mts, the URLs of files in this directory), so
// those are pinned too. An agent that loads a skill does exactly what it says,
// and a skill that names a renamed tool sends it to call something that errors.
const SKILLS_INDEX = '.well-known/agent-skills/index.json';
const SKILLS_SCHEMA = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';
// The Agent Skills naming rule: 1-64 characters of lowercase letters, digits
// and hyphens, with no hyphen first, last or doubled.
const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_DESCRIPTION_MAX = 1024;

if (!fs.existsSync(path.join(root, SKILLS_INDEX))) {
  bad(`${SKILLS_INDEX} is missing — it is the one place an agent looks to learn which skills this origin publishes`);
} else {
  const skillsIndex = parseJson(SKILLS_INDEX);
  // `undefined` is parseJson's "already reported". Anything else that is not a
  // plain object — `null`, an array, a bare string — is valid JSON and still
  // not an index, and would otherwise fall straight through every check below.
  if (skillsIndex !== undefined && (skillsIndex === null || typeof skillsIndex !== 'object' || Array.isArray(skillsIndex))) {
    bad(`${SKILLS_INDEX} is not a JSON object with $schema and skills members`);
  } else if (skillsIndex !== undefined) {
    // The $schema URI is an opaque version identifier, and a client that does
    // not recognise it is told not to process the index at all — so a typo
    // here hides every skill, not just one.
    if (skillsIndex.$schema !== SKILLS_SCHEMA) {
      bad(`${SKILLS_INDEX} has $schema ${JSON.stringify(skillsIndex.$schema)}, but v0.2.0 clients match it against ${SKILLS_SCHEMA} and skip an index they do not recognise`);
    }
    if (!Array.isArray(skillsIndex.skills) || skillsIndex.skills.length === 0) {
      bad(`${SKILLS_INDEX} has no skills array with at least one entry, so it advertises no skill at all`);
    } else {
      const listed = new Set<string>();
      skillsIndex.skills.forEach((skill: any, position: number) => {
        const label = `${SKILLS_INDEX} skill ${position + 1}`;
        const name = skill?.name;
        if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
          bad(`${label} has name ${JSON.stringify(name)} — a skill name is 1-64 characters of lowercase letters, digits and single hyphens, with no hyphen first or last`);
        } else if (listed.has(name)) {
          bad(`${label} repeats the name ${JSON.stringify(name)} — a client keys skills by name, so one of the two is unreachable`);
        } else {
          listed.add(name);
        }
        // The RFC also defines "archive". It is refused here rather than
        // waved through: nothing below can read a SKILL.md inside a tarball,
        // so an archive entry would pass with its contents unchecked. Publish
        // one by teaching this check to unpack it first.
        if (skill?.type !== 'skill-md') {
          bad(`${label} has type ${JSON.stringify(skill?.type)} — only "skill-md" is checked here, and an entry this file cannot read is an entry nothing keeps honest`);
        }
        const description = skill?.description;
        if (typeof description !== 'string' || description.trim() === '' || description.length > SKILL_DESCRIPTION_MAX) {
          bad(`${label} needs a description of 1-${SKILL_DESCRIPTION_MAX} characters — it is all an agent reads when deciding whether to load the skill`);
        }
        if (typeof skill?.url !== 'string') {
          bad(`${label} has no url, so there is no artifact to fetch`);
          return;
        }
        // Resolved the way a client resolves it (RFC 3986, against the index's
        // own URL), so a relative url is checked as the file it really names.
        let artifact;
        try {
          artifact = new URL(skill.url, `${SITE_ORIGIN}/${SKILLS_INDEX}`);
        } catch {
          bad(`${label} url ${JSON.stringify(skill.url)} is not a URL any client can resolve`);
          return;
        }
        // The RFC allows a skill hosted anywhere. This tree can only hash a
        // file it holds, so an off-origin artifact is a digest nothing checks.
        if (artifact.origin !== SITE_ORIGIN) {
          bad(`${label} url resolves to ${artifact.origin} — the digest can only be checked against a file in this tree, so the artifact has to be served from ${SITE_ORIGIN}`);
          return;
        }
        const file = checkLocal(label, artifact.pathname);
        if (file === undefined) return;
        let bytes;
        try {
          bytes = fs.readFileSync(file);
        } catch (error) {
          bad(`${label} url ${artifact.pathname} does not name a readable file (${messageOf(error)})`);
          return;
        }
        // Over the raw bytes, exactly as the RFC defines it and exactly as they
        // are served: .gitattributes pins LF, and Cloudflare serves the file
        // untouched. One comparison covers a stale hash and a malformed one
        // alike — neither can equal this — and the message carries the value to
        // paste, so the fix is a copy rather than a command to remember.
        const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
        if (skill.digest !== digest) {
          bad(`${label} digest is ${JSON.stringify(skill.digest)} but ${artifact.pathname} hashes to "${digest}" — a client that verifies the digest (the RFC makes it a MUST) rejects the skill, so update the index in the same commit as the file`);
        }

        // The SKILL.md's own frontmatter states the name and description a
        // second time, and that copy is the one an agent keeps once the skill
        // is installed. Compared as plain text, like the description under
        // index.md's H1: keep the YAML values unquoted rather than teaching
        // this to parse YAML.
        const skillMd = bytes.toString('utf8');
        const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skillMd);
        if (!frontmatter) {
          bad(`${artifact.pathname} does not open with a YAML frontmatter block ("---" on the first line) — a SKILL.md with no name and description is not a skill a client can load`);
          return;
        }
        const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(frontmatter[1])?.[1];
        if (field('name') !== name) {
          bad(`${artifact.pathname} frontmatter name ${JSON.stringify(field('name'))} disagrees with ${JSON.stringify(name)} in ${SKILLS_INDEX}`);
        }
        if (field('description') !== description) {
          bad(`${artifact.pathname} frontmatter description disagrees with the one in ${SKILLS_INDEX} — the same sentence is written twice and one copy has drifted (keep it a plain, unquoted YAML value)`);
        }

        // Every URL in the skill that lands on this origin, fenced examples
        // included: unlike llms.txt above, a URL in a code block here is not
        // documentation of a request, it is the request the agent will make.
        // The MCP endpoint is a Worker route with no file behind it, so it is
        // named rather than left to pass because a directory shares its path —
        // and matched as a whole extracted URL, never searched for as a
        // substring, which would also be satisfied by a longer URL or another
        // host that merely contains it.
        let documentsMcp = false;
        for (const [reference] of skillMd.matchAll(/https?:\/\/[^\s)<>"'`]+/g)) {
          if (reference === MCP_ENDPOINT) {
            documentsMcp = true;
            continue;
          }
          const local = sameOriginPath(reference);
          if (local === undefined || local === '/') continue;
          checkLocal(artifact.pathname, local);
        }

        // A skill that documents the MCP server restates what src/mcp.mts
        // exports, and the server card check above only keeps the card in step.
        if (documentsMcp) {
          if (protocolVersion && !skillMd.includes(`\`${protocolVersion}\``)) {
            bad(`${artifact.pathname} documents ${MCP_ENDPOINT} without naming \`${protocolVersion}\`, the only protocol revision src/mcp.mts implements`);
          }
          for (const tool of exportedTools) {
            if (!skillMd.includes(`\`${tool}\``)) {
              bad(`${artifact.pathname} documents ${MCP_ENDPOINT} without naming \`${tool}\`, a tool src/mcp.mts exports — the skill has fallen behind the server`);
            }
          }
        }
      });
    }
  }
}

// --- OAuth metadata: /.well-known/oauth-protected-resource (RFC 9728) and
// /.well-known/oauth-authorization-server (RFC 8414). This origin protects
// nothing, and for a long time said so by publishing neither document — a
// metadata file naming endpoints that do not exist is worse than no file. They
// are published now on one condition, and this block is that condition: every
// claim in them has to be TRUE of this tree. The lists of what is supported
// are empty because nothing is; the endpoints are named because src/oauth.mts
// answers them; the key set is empty because nothing is signed.
//
// Each of those is one plausible edit away from false. "Add a grant type so the
// document looks complete" turns it from a statement that nothing is on offer
// into an advertisement for a flow no client can finish, and every file
// involved stays valid JSON. So the emptiness is asserted, not assumed.
//
// The names below avoid the protocol's own on purpose. CodeQL's sensitive-data
// heuristic reads any identifier containing it as a credential, and would
// report every message this block prints as a secret written to a log. These
// are two public documents; nothing here is one.
const RESOURCE_METADATA = '.well-known/oauth-protected-resource';
const ISSUER_METADATA = '.well-known/oauth-authorization-server';
const ENDPOINT_SOURCE = 'src/oauth.mts';

/** Parsed metadata, or undefined once the reason it is unusable has been reported. */
const metadataDocument = (name: string): Record<string, unknown> | undefined => {
  if (!fs.existsSync(path.join(root, name))) {
    bad(`${name} is missing — /auth.md and the other OAuth document both point at it`);
    return undefined;
  }
  const parsed = parseJson(name);
  if (parsed === undefined) return undefined;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    bad(`${name} is not a JSON object`);
    return undefined;
  }
  return parsed;
};

// "Supports nothing" has to be written down. For most of these members an
// absent key does not mean "none": RFC 8414 reads a missing
// grant_types_supported as ["authorization_code", "implicit"], and RFC 9728
// says outright that omitting bearer_methods_supported does not indicate that
// none are supported. Only an explicit [] says it.
const requireEmptyList = (name: string, document: Record<string, unknown>, member: string, meaning: string) => {
  const value = document[member];
  if (!Array.isArray(value)) {
    bad(`${name} must state ${member} as an explicit empty array — left out, a client assumes a default rather than "none", and this origin ${meaning}`);
  } else if (value.length > 0) {
    bad(`${name} lists ${member} ${JSON.stringify(value)}, but this origin ${meaning} — an entry here advertises something no request can ever use`);
  }
};

const resourceMetadata = metadataDocument(RESOURCE_METADATA);
const issuerMetadata = metadataDocument(ISSUER_METADATA);

// Both RFCs give the client the same instruction (9728 section 3.3, 8414
// section 3.3): the identifier inside the document must be identical to the one
// the well-known URL was built from, or the document MUST NOT be used. Both
// files sit at the root of this origin, so both identifiers are the origin.
if (resourceMetadata && resourceMetadata.resource !== SITE_ORIGIN) {
  bad(`${RESOURCE_METADATA} has resource ${JSON.stringify(resourceMetadata.resource)}, but it is served for ${SITE_ORIGIN} — RFC 9728 tells a client to discard metadata whose resource is not the one it asked about`);
}
if (issuerMetadata && issuerMetadata.issuer !== SITE_ORIGIN) {
  bad(`${ISSUER_METADATA} has issuer ${JSON.stringify(issuerMetadata.issuer)}, but it is served for ${SITE_ORIGIN} — RFC 8414 tells a client to discard metadata whose issuer is not the one it asked about`);
}
if (resourceMetadata && issuerMetadata && !isDeepStrictEqual(resourceMetadata.authorization_servers, [issuerMetadata.issuer])) {
  bad(`${RESOURCE_METADATA} lists authorization_servers ${JSON.stringify(resourceMetadata.authorization_servers)}, which is not exactly the issuer in ${ISSUER_METADATA} — the first document sends a client to an authorization server the second does not describe`);
}

if (resourceMetadata) {
  requireEmptyList(RESOURCE_METADATA, resourceMetadata, 'scopes_supported', 'has no scopes, because nothing here is protected');
  requireEmptyList(RESOURCE_METADATA, resourceMetadata, 'bearer_methods_supported', 'reads no bearer token from any request');
}

// What wrangler.jsonc routes to the Worker. Read from the text, like the
// constants out of src/mcp.mts above: the file is JSONC, and all that is wanted
// from it is one array of string literals.
const workerRoutes = (() => {
  try {
    const list = /"run_worker_first"\s*:\s*\[([^\]]*)\]/.exec(read('wrangler.jsonc'));
    return list ? [...list[1].matchAll(/"([^"]*)"/g)].map((match) => match[1]) : [];
  } catch {
    return [];
  }
})();
const endpointSource = (() => {
  try {
    return read(ENDPOINT_SOURCE);
  } catch {
    return '';
  }
})();

if (issuerMetadata) {
  requireEmptyList(ISSUER_METADATA, issuerMetadata, 'grant_types_supported', 'grants nothing — /oauth/token refuses every request');
  requireEmptyList(ISSUER_METADATA, issuerMetadata, 'response_types_supported', 'authorizes nothing — /oauth/authorize refuses every request');
  requireEmptyList(ISSUER_METADATA, issuerMetadata, 'scopes_supported', 'has no scopes, because nothing here is protected');

  // Every endpoint the document names, not just the two it names today: a
  // registration or revocation endpoint added later is the same claim about a
  // URL. A static file cannot be one — the asset router answers POST with 405
  // and has no way to refuse a request in the form OAuth prescribes — so each
  // must be routed to the Worker and handled by the module that answers them.
  const endpoints = Object.entries(issuerMetadata).filter(([member]) => member.endsWith('_endpoint'));
  for (const required of ['authorization_endpoint', 'token_endpoint']) {
    if (typeof issuerMetadata[required] !== 'string') {
      bad(`${ISSUER_METADATA} has no ${required} — the document describes an authorization server without saying where it is`);
    }
  }
  for (const [member, value] of endpoints) {
    const route = typeof value === 'string' ? sameOriginPath(value) : undefined;
    if (route === undefined) {
      bad(`${ISSUER_METADATA} ${member} is ${JSON.stringify(value)}, which is not a URL on ${SITE_ORIGIN} — this site can only answer for its own origin`);
      continue;
    }
    if (!workerRoutes.includes(route)) {
      bad(`${ISSUER_METADATA} names ${member} ${route}, but wrangler.jsonc run_worker_first does not route that path to the Worker — the asset router would answer it with the 404 page`);
    }
    if (!endpointSource.includes(`'${route}'`)) {
      bad(`${ISSUER_METADATA} names ${member} ${route}, but ${ENDPOINT_SOURCE} does not handle that path — the metadata would advertise an endpoint nothing answers`);
    }
  }

  // The key set is a file like any other reference, and it has to stay empty
  // for the same reason the lists do: a key published here is a key some
  // client will try to verify a token against, and no token exists.
  const jwksPath = typeof issuerMetadata.jwks_uri === 'string' ? sameOriginPath(issuerMetadata.jwks_uri) : undefined;
  if (jwksPath === undefined) {
    bad(`${ISSUER_METADATA} jwks_uri is ${JSON.stringify(issuerMetadata.jwks_uri)}, which is not a URL on ${SITE_ORIGIN}`);
  } else if (checkLocal(ISSUER_METADATA, jwksPath) !== undefined) {
    const jwksName = jwksPath.replace(/^\//, '');
    const jwks = parseJson(jwksName);
    if (jwks !== undefined && !(Array.isArray(jwks?.keys) && jwks.keys.length === 0)) {
      bad(`${jwksName} must be exactly an empty key set ({"keys": []}) — this origin signs nothing, so a key published here verifies nothing`);
    }
  }
}

// Both documents point a reader at the prose that explains them.
for (const [name, document, member] of [
  [RESOURCE_METADATA, resourceMetadata, 'resource_documentation'],
  [ISSUER_METADATA, issuerMetadata, 'service_documentation'],
] as const) {
  const link = document?.[member];
  if (!document) continue;
  const reference = typeof link === 'string' ? sameOriginPath(link) : undefined;
  if (reference === undefined) {
    bad(`${name} ${member} is ${JSON.stringify(link)} — it should link the document that says why every list here is empty (/auth.md)`);
  } else {
    checkLocal(name, reference);
  }
}

// Neither well-known path has an extension, so Cloudflare infers no type and
// the response goes out with no Content-Type at all (measured for the server
// card above). Both RFCs make application/json a MUST.
for (const name of [RESOURCE_METADATA, ISSUER_METADATA]) {
  const rule = headerRuleValues(`/${name}`);
  if (!rule?.some((line) => /^Content-Type:\s*application\/json\b/i.test(line))) {
    bad(`_headers does not set Content-Type: application/json on /${name} — the path has no extension, so without the rule it is served with no type at all`);
  }
}


// --- /auth.md discovery: agent tooling finds this document by fetching
// /auth.md and matching an H1 that contains "auth.md". Both the file and the
// heading are load-bearing, and neither failure is visible anywhere else in
// the build: the file is not linked from any page (so the file-reference check
// above never sees it) and Markdown has no schema, so a retitled heading —
// "# Authentication" reads perfectly well to a human — silently breaks
// discovery against a green build.
//
// Only ATX (`#`) headings count, deliberately. A setext heading ("auth.md"
// over "======") is a valid Markdown H1 that scanners looking for a literal
// `#` will still miss, so accepting it here would pass files that fail in
// production. This check stays at least as strict as the consumer.
const authMdPath = path.join(root, 'auth.md');
if (!fs.existsSync(authMdPath)) {
  bad('auth.md is missing — /auth.md is the discovery document agents fetch for this origin');
} else {
  // Fenced blocks first: a `# auth.md` inside a shell example is a comment,
  // not a heading, and must not satisfy the requirement.
  const authMd = fs.readFileSync(authMdPath, 'utf8').replace(/^```[\s\S]*?^```/gm, '');
  const h1s = [...authMd.matchAll(/^#[ \t]+(.*)$/gm)].map(([, text]) => text.trim());
  if (!h1s.some((text) => text.toLowerCase().includes('auth.md'))) {
    bad(h1s.length === 0
      ? 'auth.md has no H1 heading containing "auth.md" (found no ATX H1 at all) — agents locate the document by that heading'
      : `auth.md has no H1 heading containing "auth.md" — found [${h1s.join(', ')}]`);
  }

  // This document has to say whether /mcp wants credentials. It is the question
  // an agent asks before connecting, and silence is the one answer it cannot act
  // on — it either guesses or gives up. The card declares no authentication
  // scheme, which only reads as "none needed" if something states the absence is
  // deliberate; this file is that something.
  //
  // Unconditional, deliberately. Gating it on the card's existence looked more
  // careful and was worse: the three card paths are themselves required above,
  // so "no card published" is unreachable in a tree that passes at all, and the
  // guard would have been a branch no test could ever enter. Retiring the server
  // means editing this check, which is the honest cost of removing it.
  if (!/\/mcp\b/.test(authMd)) {
    bad('auth.md never mentions /mcp, but an MCP server card is published — an agent that reads the auth policy learns nothing about whether the server it just discovered needs a credential');
  }
}

// index.html's <meta name="description"> is the site's one summary sentence,
// and TWO markdown documents quote it back under their H1: index.md below and
// llms.txt further down. Extracted once here so the two comparisons cannot
// disagree about what they are comparing against.
const descriptionMatch = indexHtml.match(/<meta\s+name="description"\s+content="([^"]*)"/i);

// --- The description is a search snippet, and has to fit in one. A result
// page shows roughly 160 characters and cuts the rest mid-word; this tag was
// the whole 324-character bio until an audit pointed that out (December 2026),
// so about half of it was never shown. The limit is a character count, which
// is cruder than the pixel width a search engine really cuts at, and it is the
// number every guideline is written in.
//
// og:description and twitter:description are the same sentence for link
// previews. Three tags, hand-written, and nothing renders two of them side by
// side — so they are held to the first here, the way index.md and llms.txt are
// below. The page's bio paragraph and the JSON-LD description are NOT part of
// this: they are the long form, and are meant to say more.
//
// Every page in INDEXABLE_PAGES has a search result, so every one is held to
// both rules; index.md and llms.txt quote only the homepage's.
const DESCRIPTION_LIMIT = 160;
const titles = new Map<string, string>();
for (const [file, html] of INDEXABLE_PAGES) {
  const title = /<title>([^<]+)<\/title>/.exec(withoutComments(html))?.[1];
  if (title === undefined) bad(`${file} has no title`);
  else if (titles.has(title)) bad(`${file} has the title of ${titles.get(title)}, so a search result cannot tell the two apart: ${title}`);
  else titles.set(title, file);
  const metaTags = startTags(html).filter((tag) => /^<meta\b/i.test(tag));
  const contentsOf = (attribute: string, name: string) => metaTags
    .filter((tag) => attributeOf(tag, attribute)?.toLowerCase() === name)
    .map((tag) => attributeOf(tag, 'content') ?? '');
  const descriptions = contentsOf('name', 'description');
  if (descriptions.length !== 1) {
    bad(`${file} has ${descriptions.length} meta description elements — it needs exactly one, or a search engine writes the snippet itself`);
    continue;
  }
  const [description] = descriptions;
  // Counted in code points, so a character outside the BMP is one, as it is to
  // a reader; so is an escaped one, such as &amp;.
  const length = [...description.replace(/&(?:#\w+|\w+);/g, '-')].length;
  if (length > DESCRIPTION_LIMIT) {
    const copies = ['og:description', 'twitter:description', ...(file === 'index.html' ? ['index.md', 'llms.txt'] : [])];
    bad(`${file} meta description is ${length} characters — a search result shows about ${DESCRIPTION_LIMIT} and cuts the rest, so the limit is ${DESCRIPTION_LIMIT}. Shorten it (and the copies that quote it: ${copies.join(', ')})`);
  }
  for (const [attribute, name] of [['property', 'og:description'], ['name', 'twitter:description']]) {
    const values = contentsOf(attribute, name);
    if (values.length !== 1) {
      bad(`${file} has ${values.length} ${name} meta elements — it needs exactly one, repeating the meta description, or a shared link previews with no description or the wrong one`);
    } else if (values[0] !== description) {
      bad(`${file} ${name} is not the meta description verbatim — the same sentence is written in three tags and one copy has drifted\n      ${name}: ${values[0]}\n      description: ${description}`);
    }
  }
}

/**
 * The blockquote directly under a markdown document's H1, one array entry per
 * line, normalized the way Markdown itself renders it: the `> ` marker comes
 * off each line, and joining with a space is what a single newline inside a
 * quote renders as. Empty when the document has no blockquote there.
 */
const summaryBlockquote = (markdown: string): string[] => {
  const lines = markdown.split('\n');
  const summary: string[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === '') {
      if (summary.length > 0) break;
      continue;
    }
    if (!line.startsWith('>')) break;
    summary.push(line.replace(/^>[ \t]?/, ''));
  }
  return summary;
};

// --- /index.md, the markdown twin of the homepage. src/worker.mts serves it
// from / when the request names `text/markdown` in `Accept`, so for an agent
// asking for markdown this file IS the homepage — and no browser ever renders
// it, which makes every failure here invisible outside CI. The twin is
// hand-written on purpose (generating it would be the build step this site has
// never had), so it can only be kept honest by checking it against the files it
// restates: it must exist, it must open with the H1 a markdown reader shows as
// the title, the blockquote under that H1 must be index.html's meta description
// verbatim, and its talks list must agree with `static/js/talks.js` in both
// directions. The talks one is the drift that will actually happen: a talk gets
// added to talks.js and api/talks.json (README tells you to do both) and the
// twin quietly keeps serving the old list to every agent that prefers markdown.
const MARKDOWN_TWIN = 'index.md';
/** One talk as its entry in the twin. Abstracts are one line per paragraph. */
const renderTwinTalk = (talk: Talk): string => [
  `### ${talk.title}`,
  [
    `${[talk.where, talk.location, talk.date].filter(Boolean).join(' — ')}.`,
    [
      ...(talk.link ? [`[Event](${talk.link})`] : []),
      ...(talk.speakerdeck ? [`[Slides](https://speakerdeck.com/player/${talk.speakerdeck})`] : []),
      ...(talk.youtube ? [`[Video](https://www.youtube.com/watch?v=${talk.youtube})`] : []),
    ].join('\n· '),
  ].filter(Boolean).join('\n'),
  ...(talk.description ?? []),
].join('\n\n');
const twinPath = path.join(root, MARKDOWN_TWIN);
if (!fs.existsSync(twinPath)) {
  bad(`${MARKDOWN_TWIN} is missing — / would fall back to HTML for every agent that asks for markdown`);
} else {
  const twin = fs.readFileSync(twinPath, 'utf8');
  // Anchored at the start of the file, not at any line: the first thing in a
  // markdown document is its title, and front matter or a stray preamble ahead
  // of it is exactly the kind of "generator crept in" change to reject.
  if (!/^#[ \t]+\S/.test(twin)) {
    bad(`${MARKDOWN_TWIN} does not start with an ATX H1 ("# Jared Burrows") — the markdown homepage has no title`);
  }

  // The summary has exactly one source. index.html's <meta name="description">
  // is the sentence search engines and link unfurls quote; the twin quotes it
  // back, as the blockquote directly under the H1, so an agent gets the same
  // sentence a search result would. It is a blockquote and not a paragraph
  // precisely so the prose beneath it can carry only what the summary does not
  // already say — the two used to restate each other (BUGS.md B3). Two
  // hand-written copies of one sentence drift silently — nothing renders both —
  // so what `summaryBlockquote` renders is compared byte for byte. Both sides
  // stay plain text: an HTML entity on one side and its character on the other
  // fails this check, and the fix is to keep both plain rather than to teach it
  // to decode.
  if (!descriptionMatch) {
    bad('index.html: <meta name="description"> not found, so the markdown twin has nothing to match its summary blockquote against');
  } else if (/^#[ \t]+\S/.test(twin)) {
    const summary = summaryBlockquote(twin);
    if (summary.length === 0) {
      bad(`${MARKDOWN_TWIN} has no summary blockquote under its H1 — the first thing after the title must be index.html's meta description, quoted`);
    } else if (summary.join(' ') !== descriptionMatch[1]) {
      bad(`${MARKDOWN_TWIN} summary blockquote is not index.html's meta description verbatim — the same sentence is written twice and one copy has drifted\n      ${MARKDOWN_TWIN}:   ${summary.join(' ')}\n      index.html: ${descriptionMatch[1]}`);
    }
  }

  // The talks list, in both directions. The forward half (every published talk
  // is in the twin) catches the add that forgets the twin; the reverse half
  // catches the delete that forgets it, which is the one nothing else can see —
  // a talk dropped from talks.js and api/talks.json keeps being served to every
  // agent that reads markdown. Counted, not set-compared, because two talks
  // share the title "The Road to Single Dex", so losing one of them is invisible
  // to a containment test. Only `### ` headings inside the `## Talks` section
  // count: prose elsewhere in the file that mentions a title must not satisfy
  // the requirement, and a heading outside that section is not part of the
  // twin's talks list. Order is not checked — the HTML page sorts itself.
  const twinLines = twin.split('\n');
  const talksHeading = twinLines.findIndex((line) => /^##[ \t]+Talks[ \t]*$/.test(line));
  if (talksHeading === -1) {
    bad(`${MARKDOWN_TWIN} has no "## Talks" section — the markdown homepage publishes no talks at all`);
  } else {
    const listed = [];
    for (let i = talksHeading + 1; i < twinLines.length && !/^##[ \t]/.test(twinLines[i]); i += 1) {
      const heading = twinLines[i].match(/^###[ \t]+(.*?)[ \t]*$/);
      if (heading) listed.push(heading[1]);
    }
    const tally = (titles: string[]): Map<string, number> => titles.reduce(
      (counts, title) => counts.set(title, (counts.get(title) ?? 0) + 1),
      new Map<string, number>());
    const published = tally((talksFromJs ?? []).map((talk: Talk) => talk.title));
    const twinned = tally(listed);
    for (const title of new Set([...published.keys(), ...twinned.keys()])) {
      const inJs = published.get(title) ?? 0;
      const inTwin = twinned.get(title) ?? 0;
      if (inTwin === 0) {
        bad(`${MARKDOWN_TWIN} does not list the talk "${title}" from static/js/talks.js — the HTML and markdown homepages would disagree about the talks`);
      } else if (inJs === 0) {
        bad(`${MARKDOWN_TWIN} lists a talk "${title}" that static/js/talks.js does not publish — the markdown homepage would keep serving a talk the site has dropped`);
      } else if (inJs !== inTwin) {
        bad(`${MARKDOWN_TWIN} lists the talk "${title}" ${inTwin} time(s) but static/js/talks.js publishes it ${inJs} time(s) — the HTML and markdown homepages would disagree about the talks`);
      }
    }
    // Titles agreeing is not the talks agreeing: the twin listed all three for
    // months without a word of what they were about. So the entries are held to
    // talks.js as a block too, rendered the one canonical way like the markup
    // in index.html, and printed to paste when they differ.
    if (Array.isArray(talksFromJs)) {
      const rendered = newestFirst(talksFromJs).map(renderTwinTalk).join('\n\n');
      if (!twin.includes(`\n${rendered}\n`)) {
        bad(`${MARKDOWN_TWIN}: the talks are not what static/js/talks.js renders to — an agent reading markdown would be told something else about them than a reader of the page. Replace the ### entries under "## Talks" with exactly this:\n${rendered}`);
      }
    }
  }
}

// The markup half of the same contract: an agent that parses HTML rather than
// guessing URLs finds the twin through rel=alternate, and it is the only
// discovery path that survives the Worker being rolled back.
const headMatch = indexHtml.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
if (!headMatch) {
  bad('index.html: no <head> element found');
} else {
  const alternateLink = [...headMatch[1].matchAll(/<link\b[^>]*>/gi)]
    .map(([tag]) => tag)
    .find((tag) => /\srel="alternate"/i.test(tag) && /\stype="text\/markdown"/i.test(tag));
  if (!alternateLink) {
    bad(`index.html head has no <link rel="alternate" type="text/markdown"> pointing at /${MARKDOWN_TWIN}`);
  } else if (!new RegExp(`\\shref="/${MARKDOWN_TWIN.replace('.', '\\.')}"`).test(alternateLink)) {
    bad(`index.html rel=alternate markdown link does not point at /${MARKDOWN_TWIN}: ${alternateLink}`);
  }
}

// The twin is a copy of /, so it says so: without a canonical, /index.md is a
// second page carrying the homepage's text. Markdown has no <link>, which
// leaves the response header. The Worker's markdown answer on / republishes
// these headers, where the same line is the page naming itself.
const TWIN_CANONICAL = `Link: <${SITE_ORIGIN}/>; rel="canonical"`;
if (!headerRuleValues(`/${MARKDOWN_TWIN}`)?.includes(TWIN_CANONICAL)) {
  bad(`_headers "/${MARKDOWN_TWIN}" rule does not set "${TWIN_CANONICAL}" — the markdown copy of the homepage would compete with it in search`);
}

// And the cache half: / has two representations now, so a downstream cache that
// never sees the Accept header would be free to hand the markdown to a browser.
// src/worker.mts sets Vary on the responses it builds, but the ones it hands
// back untouched (a 304 has no body to re-wrap) get it only from here — and
// this is also what keeps / varying if the Worker is ever rolled back. Vary is
// only half the protection; the TTL half is checked with the other _headers
// rules below, because Cloudflare's own cache does not honour Vary.
const homepageRule = headerRuleValues('/');
if (!homepageRule) {
  bad('_headers has no "/" rule, so the homepage cannot carry Vary: Accept');
} else {
  const varyValues = homepageRule
    .filter((line) => /^Vary:/i.test(line))
    .flatMap((line) => line.slice(line.indexOf(':') + 1).split(',').map((value) => value.trim().toLowerCase()));
  if (!varyValues.includes('accept')) {
    bad('_headers "/" rule does not set Vary: Accept — / is content-negotiated between HTML and markdown, so caches must key on Accept');
  }
}

// --- The HTML pages served at exact paths state their charset (SECURITY.md
// S46). Without the rule Cloudflare infers a bare text/html; an explicit
// Content-Type replaces that rather than joining with it. Byte-exact: a
// different casing or spacing is legal HTTP, but this is the one line the
// file is meant to hold, and comparing it whole leaves nothing to parse.
const HTML_CONTENT_TYPE = 'Content-Type: text/html; charset=utf-8';
for (const htmlPath of ['/', '/api/', '/blog/', '/blog/2*']) {
  const rule = headerRuleValues(htmlPath);
  if (!rule?.includes(HTML_CONTENT_TYPE)) {
    bad(`_headers "${htmlPath}" rule does not set "${HTML_CONTENT_TYPE}" — without it the page is served as text/html with no charset`);
  }
}

// --- /llms.txt, the link index described by llmstxt.org. Where index.md is a
// copy of the homepage, this file restates no content at all: it is nothing but
// links to the documents the rest of this tree serves — and that is exactly what
// makes it rot silently. Nothing renders it, no page links to it, and no other
// check reaches it, so renaming /auth.md or /api/openapi.json leaves a dangling
// link here that only an agent following it would ever discover. Checked: the
// file exists, it opens with the H1 that is the format's one required element
// (and the whole of what an "llms.txt follows recommendations" audit looks for),
// its summary blockquote is the same sentence index.md and index.html publish,
// and every link of its own that lands back on this origin names a real file.
const LLMS_TXT = 'llms.txt';
const llmsPath = path.join(root, LLMS_TXT);
if (!fs.existsSync(llmsPath)) {
  bad(`${LLMS_TXT} is missing — /llms.txt is the index an agent fetches to find every other document on this origin`);
} else {
  // Fenced blocks come off first, as in auth.md above: a heading or a link
  // inside a shell example is documentation of a URL, not a reference to one.
  const llms = fs.readFileSync(llmsPath, 'utf8').replace(/^```[\s\S]*?^```/gm, '');
  // Anchored at the start of the file for the same reason as the twin: the H1
  // is the title, and front matter ahead of it is a generator creeping in.
  if (!/^#[ \t]+\S/.test(llms)) {
    bad(`${LLMS_TXT} does not start with an ATX H1 ("# Jared Burrows") — the H1 is the one element llms.txt requires, and an agent has no name for this site without it`);
  } else if (descriptionMatch) {
    const summary = summaryBlockquote(llms);
    if (summary.length === 0) {
      bad(`${LLMS_TXT} has no summary blockquote under its H1 — the first thing after the title must be index.html's meta description, quoted`);
    } else if (summary.join(' ') !== descriptionMatch[1]) {
      bad(`${LLMS_TXT} summary blockquote is not index.html's meta description verbatim — the same sentence is written twice and one copy has drifted\n      ${LLMS_TXT}:   ${summary.join(' ')}\n      index.html: ${descriptionMatch[1]}`);
    }
  }

  // Every link that lands on this origin, including the ones written inside a
  // bullet's notes — an agent follows those like any other. Absolute URLs go
  // through sameOriginPath, as everywhere else in this file, so a rewritten
  // host cannot smuggle a reference past the check; a root-relative target is
  // same-origin by construction and needs no parsing. Off-origin links (the
  // app site, GitHub, LinkedIn) are not this tree's to keep honest.
  for (const [, target] of llms.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const reference = sameOriginPath(target) ?? (/^\/(?!\/)/.test(target) ? target : undefined);
    if (reference !== undefined) checkLocal(LLMS_TXT, reference);
  }

  // What the index is for: the one page here besides the homepage, and how to
  // reach the person. The address is the one the homepage publishes.
  const mailto = startTags(indexHtml).map((tag) => attributeOf(tag, 'href')).find((href) => href?.startsWith('mailto:'));
  for (const target of [`${SITE_ORIGIN}/api/`, mailto, `${SITE_ORIGIN}/.well-known/security.txt`]) {
    if (target !== undefined && !llms.includes(`](${target})`)) {
      bad(`${LLMS_TXT} does not link ${target} — an agent that starts from the index would never find it`);
    }
  }
}

// --- Both markdown documents name the MCP server and the A2A agent. They are
// what an agent reads, and nothing visible on the homepage mentions either.
for (const [file, prefix] of [['index.md', ''], [LLMS_TXT, SITE_ORIGIN]]) {
  for (const target of ['/mcp/server-card', '/.well-known/agent-card.json']) {
    if (fs.existsSync(path.join(root, file)) && !read(file).includes(`](${prefix}${target})`)) {
      bad(`${file} does not link ${prefix}${target} — an agent that reads it would never learn it can ask for the talks over MCP or A2A`);
    }
  }
}

// --- Links that open a new tab say so. The arrow says it to the eye; a screen
// reader gets it from one hidden sentence every such link points at, which
// leaves the link's own name alone.
for (const [file, html] of HTML_PAGES) {
  const tags = startTags(html);
  const newTab = tags.filter((tag) => /^<a\b/i.test(tag) && attributeOf(tag, 'target') === '_blank');
  if (newTab.length > 0 && !tags.some((tag) => attributeOf(tag, 'id') === 'new-tab')) {
    bad(`${file} has links that open a new tab and no element with id="new-tab" to say so`);
  }
  for (const tag of newTab) {
    if (attributeOf(tag, 'aria-describedby') !== 'new-tab') {
      bad(`${file} link to ${attributeOf(tag, 'href')} opens a new tab without aria-describedby="new-tab" — a screen reader user is moved with no warning`);
    }
  }
}

// --- The open-source list. The rows on the homepage are the copy a human
// edits; index.md and llms.txt restate them for agents, one line per project.
// Both are rendered from the rows and compared as a block, so a project added,
// dropped, reordered or reworded in one file alone fails, and the failure
// prints the lines to paste.
const projectsStart = indexHtml.indexOf('<div class="projects">');
const projectsHtml = projectsStart === -1 ? '' : indexHtml.slice(projectsStart, indexHtml.indexOf('</nav>', projectsStart));
/** The reverse of escapeAttribute: markdown and plain text carry the characters. */
const unescapeText = (text: string) => text
  .replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const projectRows = [...projectsHtml
  .matchAll(/<a href="([^"]+)"[^>]*>\s*<span class="t">([^<]+)<\/span>\s*<span class="d">([^<]+)<\/span>/g)]
  .map(([, url, name, line]) => ({ url: unescapeText(url), name: unescapeText(name), line: unescapeText(line) }));
const projectLinks = startTags(projectsHtml).filter((tag) => /^<a\b/i.test(tag)).length;
if (projectRows.length === 0) {
  bad('index.html has no <div class="projects"> with rows in it — the open-source section is missing, and index.md and llms.txt have nothing to be compared to');
} else if (projectRows.length !== projectLinks) {
  bad(`index.html: ${projectLinks} links in <div class="projects">, but only ${projectRows.length} can be read as a project row — each is <a href="…"> holding <span class="t">, then <span class="d">, with plain text in both, or index.md and llms.txt cannot be compared to it`);
} else {
  for (const [name, separator] of [[MARKDOWN_TWIN, ' — '], [LLMS_TXT, ': ']]) {
    if (!fs.existsSync(path.join(root, name))) continue;
    const list = projectRows.map((row) => `- [${row.name}](${row.url})${separator}${row.line}`).join('\n');
    if (!read(name).includes(`\n## Open source\n\n${list}\n\n`)) {
      bad(`${name}: the "## Open source" section is not what index.html lists — an agent would be told about different projects from the ones on the page. It should be exactly this:\n## Open source\n\n${list}`);
    }
  }
}

// --- The experience list, held the same way: the rows on the homepage are the
// copy a human edits, and index.md repeats them, one line per job.
const jobsPage = withoutComments(indexHtml);
const jobsStart = jobsPage.indexOf('<div class="jobs">');
const jobsHtml = jobsStart === -1 ? '' : jobsPage.slice(jobsStart, jobsPage.indexOf('</ul>', jobsStart));
const jobRows = [...jobsHtml
  .matchAll(/<li>\s*<span class="t">([^<]+)<\/span>\s*<span class="role">([^<]+)<\/span>\s*<span class="yrs">([^<]+)<\/span>\s*<span class="d">([^<]+)<\/span>\s*<\/li>/g)]
  .map(([, ...cells]) => cells.map(unescapeText));
const jobItems = startTags(jobsHtml).filter((tag) => /^<li\b/i.test(tag)).length;
if (jobRows.length === 0) {
  bad('index.html has no <div class="jobs"> with rows in it — the experience section is missing, and index.md has nothing to be compared to');
} else if (jobRows.length !== jobItems) {
  bad(`index.html: ${jobItems} items in <div class="jobs">, but only ${jobRows.length} can be read as a job — each is <li> holding <span class="t">, <span class="role">, <span class="yrs"> and <span class="d">, in that order, with plain text in each, or index.md cannot be compared to it`);
} else if (!jobsHtml.includes('<ul role="list">')) {
  bad('index.html: the list in <div class="jobs"> is not <ul role="list"> — its grid rows have no marker, so without the role Safari does not tell VoiceOver it is a list');
} else if (fs.existsSync(twinPath)) {
  const list = jobRows.map(([company, role, years, work]) => `- ${company} — ${role}, ${years}. ${work}`).join('\n');
  if (!read(MARKDOWN_TWIN).includes(`\n## Experience\n\n${list}\n\n`)) {
    bad(`${MARKDOWN_TWIN}: the "## Experience" section is not what index.html lists — an agent would be told about different jobs from the ones on the page. It should be exactly this:\n## Experience\n\n${list}`);
  }
}

// --- The same two lists in the JSON-LD: the jobs in the Person, and a node per
// project.
const [undecoded] = /&(?!(?:amp|lt|gt|quot);)#?\w+;/.exec(projectsHtml + jobsHtml) ?? [];
if (undecoded !== undefined) {
  bad(`index.html: a job or project row has ${undecoded}, which this check would copy into the JSON-LD as written — use the character itself`);
}
// Each employer's own site, which only says which company is meant. The page does
// not link to them, so a new employer needs a line here.
const COMPANY_SITES: Record<string, string> = {
  Adobe: 'https://www.adobe.com/',
  Google: 'https://www.google.com/',
  Microsoft: 'https://www.microsoft.com/',
  Yahoo: 'https://www.yahoo.com/',
  'Northrop Grumman': 'https://www.northropgrumman.com/',
};
if (jobRows.length > 0 && jobRows.length === jobItems) {
  // By name, so two jobs at one company are one employer. Its newest row, which
  // comes first, says whether he still works there.
  const employers = new Map<string, { current: boolean, organization: object }>();
  const hasOccupation: object[] = [];
  let complete = true;
  for (const [company, role, years, work] of jobRows) {
    const [, startDate, endDate = startDate] = /^(\d{4})(?:–(\d{4}|present))?$/.exec(years) ?? [];
    if (startDate === undefined) {
      bad(`index.html: the years of the ${company} job are ${JSON.stringify(years)} — write 2024, 2018–2023 or 2025–present, with an en dash, or the JSON-LD has no dates to give`);
      complete = false;
    }
    const current = endDate === 'present';
    // The dates are here and not on alumniOf, where schema.org reads startDate as
    // the day someone left.
    hasOccupation.push({
      '@type': 'Role', startDate, ...(current ? {} : { endDate }), hasOccupation: { '@type': 'Occupation', name: role, description: work },
    });
    // A consultant's row names a client, not an employer.
    if (/\bConsultant$/.test(role) || employers.has(company)) continue;
    if (!COMPANY_SITES[company]) {
      bad(`.github/validate-site.ts: COMPANY_SITES has no address for ${JSON.stringify(company)} — add the company's own site there, then run this again for the JSON-LD to paste`);
      complete = false;
    }
    employers.set(company, { current, organization: { '@type': 'Organization', name: company, url: COMPANY_SITES[company] } });
  }
  const organizations = (current: boolean) => [...employers.values()].filter((employer) => employer.current === current).map(({ organization }) => organization);
  const [worksFor, alumniOf] = [organizations(true), organizations(false)];
  const jobs = {
    ...(worksFor.length > 0 ? { worksFor: worksFor.length === 1 ? worksFor[0] : worksFor } : {}),
    ...(alumniOf.length > 0 ? { alumniOf } : {}),
    hasOccupation,
  };
  const person = homepageEntities.find((node) => node?.['@id'] === PERSON_ID) ?? {};
  const written = Object.fromEntries(['worksFor', 'alumniOf', 'hasOccupation'].filter((name) => name in person).map((name) => [name, person[name]]));
  if (complete && !isDeepStrictEqual(written, jobs)) {
    const block = pageJson(jobs, 2).split('\n').slice(1, -1).map((line) => `          ${line}`).join('\n');
    bad(`index.html: the jobs in the JSON-LD Person are not the ones in <div class="jobs"> — a search engine would be told about different jobs from the ones on the page. Replace worksFor, alumniOf and hasOccupation, above sameAs, with exactly this:\n${block},`);
  }
}
if (projectRows.length > 0 && projectRows.length === projectLinks) {
  const projects = projectRows.map(({ url, name, line }) => ({
    '@type': 'SoftwareSourceCode', name, description: line, codeRepository: url, url, author: { '@id': PERSON_ID },
  }));
  if (!isDeepStrictEqual(homepageEntities.filter((node) => node?.['@type'] === 'SoftwareSourceCode'), projects)) {
    bad(`index.html: the projects in the JSON-LD @graph are not the ones in <div class="projects"> — a search engine would be told about different projects from the ones on the page. Replace the SoftwareSourceCode nodes with exactly this:\n${graphBlock(projects)}`);
  }
}

// --- The other two facts the JSON-LD repeats: when the page last changed, and
// the blog it links to.
const homeLastmod = withoutComments(sitemapXml).match(/<loc>https:\/\/jaredsburrows\.com\/<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/)?.[1];
if (homeLastmod === undefined) {
  bad('sitemap.xml has no lastmod right after the loc of / — the ProfilePage in the JSON-LD has no dateModified to match');
} else if (!homepageEntities.some((node) => node?.['@type'] === 'ProfilePage' && node.dateModified === homeLastmod)) {
  bad(`index.html JSON-LD has no ProfilePage whose dateModified is ${JSON.stringify(homeLastmod)}, the lastmod of / in sitemap.xml — change the two together`);
}
const blogName = withoutComments(indexHtml).match(/<a href="\/blog\/">\s*<span class="t">([^<]+)<\/span>/)?.[1];
const blog = blogName === undefined ? undefined
  : { '@type': 'Blog', '@id': `${SITE_ORIGIN}/blog/#blog`, name: unescapeText(blogName), url: `${SITE_ORIGIN}/blog/` };
if (!homepageEntities.some((node) => node?.['@id'] === WEBSITE_ID && isDeepStrictEqual(node.hasPart, blog))) {
  bad(blog
    ? `index.html JSON-LD has no WebSite whose hasPart is ${pageJson(blog)}, the blog the page links to`
    : 'index.html JSON-LD has a WebSite with a hasPart, but the page has no row that links to /blog/');
}

// --- One spelling per profile. LinkedIn was linked at linkedin.com on the page
// and at www.linkedin.com in the JSON-LD, and burrowsapps.com the other way
// around: to a crawler matching sameAs against the links, two profiles. The
// page's rel=me links are the reference; a URL elsewhere that differs from one
// only by `www.` or a trailing slash is the same profile misspelled.
const profileKey = (url: string) => url.replace(/^https:\/\/(www\.)?/, '').replace(/\/$/, '');
const profileUrls = new Map(startTags(indexHtml)
  .filter((tag) => /^<a\b/i.test(tag) && attributeOf(tag, 'rel')?.split(/\s+/).includes('me'))
  .map((tag) => attributeOf(tag, 'href') ?? '')
  .map((url) => [profileKey(url), url]));
const markdownLinks = (name: string): string[] => (fs.existsSync(path.join(root, name))
  ? [...read(name).matchAll(/\]\(([^)\s]+)\)/g)].map(([, target]) => target)
  : []);
for (const [where, urls] of [
  ['index.html JSON-LD sameAs', homepageEntities.flatMap((node) => node?.sameAs ?? [])],
  [MARKDOWN_TWIN, markdownLinks(MARKDOWN_TWIN)],
  [LLMS_TXT, markdownLinks(LLMS_TXT)],
] as Array<[string, string[]]>) {
  for (const url of urls) {
    const expected = profileUrls.get(profileKey(url));
    if (expected !== undefined && expected !== url) {
      bad(`${where} spells a profile ${url}, but index.html links it as ${expected} — one profile, one URL`);
    }
  }
}

// --- _headers: the same header set by two rules that can match one path
// comma-joins into a single broken value. Overlap heuristic: a glob's
// "sample" is the glob with * removed; two patterns overlap when either
// pattern's regex matches the other's sample.
/** One `_headers` block: the glob it matches, and the headers it sets under it. */
interface HeaderRule {
  pattern: string;
  names: string[];
  set: Array<{ name: string, value: string }>;
}
const rules: HeaderRule[] = [];
for (const line of headers.split('\n')) {
  if (/^\s*(#|$)/.test(line)) continue;
  if (/^\S/.test(line)) {
    if (!line.startsWith('/')) bad(`_headers: pattern "${line.trim()}" must start with /`);
    rules.push({ pattern: line.trim(), names: [], set: [] });
  } else {
    const match = line.trim().match(/^([A-Za-z-]+):\s/);
    if (!match) bad(`_headers: malformed header line "${line.trim()}"`);
    else if (rules.length === 0) bad(`_headers: header line "${line.trim()}" before any pattern`);
    else {
      const trimmed = line.trim();
      // The `rules.length === 0` branch above is what guarantees this exists.
      const rule = rules.at(-1) as HeaderRule;
      rule.names.push(match[1]);
      rule.set.push({ name: match[1], value: trimmed.slice(trimmed.indexOf(':') + 1).trim() });
    }
  }
}
/** @param pattern A `_headers` glob, e.g. `/static/*`. */
const globRegex = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
const overlaps = (a: string, b: string) => globRegex(a).test(b.replace(/\*/g, '')) || globRegex(b).test(a.replace(/\*/g, ''));
for (let i = 0; i < rules.length; i += 1) {
  for (let j = i + 1; j < rules.length; j += 1) {
    if (!overlaps(rules[i].pattern, rules[j].pattern)) continue;
    // Field names are case-insensitive (RFC 9110 5.1), so `cache-control` on
    // one rule and `Cache-Control` on another still join (SECURITY.md S50).
    const later = rules[j].names.map((other) => other.toLowerCase());
    for (const name of rules[i].names) {
      if (later.includes(name.toLowerCase())) {
        bad(`_headers: ${name} is set by overlapping rules ${rules[i].pattern} and ${rules[j].pattern} — the values would comma-join`);
      }
    }
  }
}

// --- _headers: every page gets its own browsing context group (SECURITY.md
// S47). Cross-Origin-Opener-Policy: same-origin severs window.opener in both
// directions, so a cross-origin page that opens or is opened by this site cannot
// navigate it or read its window. Nothing here needs the link: no page calls
// window.open or reads window.opener, and outbound links are rel=noopener. It is
// on /*, which the asset router applies to every asset — the Worker's / responses
// included, since both of its branches re-wrap a binding response's headers.
// Its two siblings stay off on purpose: Cross-Origin-Embedder-Policy:
// require-corp blocks the YouTube and Speaker Deck iframes and the speakerd.s3
// thumbnails, and Cross-Origin-Resource-Policy would block the cross-site <img>
// of the avatar and icon that the agent card and Open Graph metadata publish
// for others to load. The site needs no cross-origin isolation.
const siteWideRule = rules.find((rule) => rule.pattern === '/*');
const openerPolicy = siteWideRule?.set.filter(({ name }) => name.toLowerCase() === 'cross-origin-opener-policy') ?? [];
if (openerPolicy.length !== 1 || openerPolicy[0].value !== 'same-origin') {
  bad('_headers "/*" rule must set Cross-Origin-Opener-Policy: same-origin exactly once (SECURITY.md S47)');
}
// Any other rule setting it would join onto /*'s value: `same-origin,
// unsafe-none` is not a valid token, so browsers fall back to unsafe-none and
// S47 is silently undone on those paths (SECURITY.md S50). Checked here, by
// name alone, because the overlap check above only sees overlaps its sample
// heuristic finds.
for (const rule of rules.filter((candidate) => candidate.pattern !== '/*')) {
  for (const { name } of rule.set) {
    if (name.toLowerCase() === 'cross-origin-opener-policy') {
      bad(`_headers rule ${rule.pattern} sets ${name} — only "/*" may set it, or the values join and browsers fall back to unsafe-none (SECURITY.md S50)`);
    }
  }
}
for (const rule of rules) {
  for (const { name } of rule.set) {
    if (['cross-origin-embedder-policy', 'cross-origin-resource-policy'].includes(name.toLowerCase())) {
      bad(`_headers rule ${rule.pattern} sets ${name} — it would block the talk embeds, the S3 thumbnails or the published avatar and icon (SECURITY.md S47)`);
    }
  }
}

// --- _headers: / is content-negotiated, so it must never be given a TTL.
// Two representations share one URL (src/worker.mts answers Accept:
// text/markdown with index.md, everything else with the HTML), and Vary does
// not protect them from each other at the edge: Cloudflare's cache keys on the
// URL and Accept-Encoding, and ignores Vary for every other request header —
// production already returns cf-cache-status: HIT for /, so that cache is in
// scope. The only thing keeping the two apart today is that / is never stored:
// Workers Assets serves it max-age=0, must-revalidate, so every hit
// revalidates through the Worker. Give / a positive max-age or s-maxage — in
// its own rule or in any glob that matches it — and one agent request with
// Accept: text/markdown fills the shared entry that every browser and
// Googlebot behind it then reads. That is cache poisoning of the homepage with
// nothing else in the build going red, which is why it is an invariant here
// rather than a comment in _headers. A zero TTL is fine: pinning
// `Cache-Control: public, max-age=0, must-revalidate` on / states the default
// rather than changing it.
//
// The Worker pins the same value on the markdown response (src/worker.mts,
// SECURITY.md S6), which covers the route this check cannot see — that response
// republishes /index.md's headers under / — and this check covers the route the
// pin cannot: a TTL on / itself, where the HTML branch hands the asset router's
// response straight back. Neither is a substitute for the other, and neither
// can see a zone-level Cache Rule (README says so).
const NEGOTIATED_PATH = '/';
// Every header name that decides how long a copy of / may be reused, not just
// the obvious one: Cloudflare reads CDN-Cache-Control for its own cache, and
// Cloudflare-CDN-Cache-Control in preference to both. Neither is forwarded to
// the client, so checking Cache-Control alone misses the two spellings a
// Cloudflare-specific "how do I cache this?" reaches for — and misses them
// invisibly, since a curl against production would not show them either
// (SECURITY.md S7).
const TTL_HEADERS = ['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control'];
// Every directive that lets a shared cache answer from a stored copy instead of
// revalidating through the Worker. stale-while-revalidate and stale-if-error do
// it after max-age has run out, so `max-age=0, stale-while-revalidate=600` is
// the same poisoning window arriving by another route.
const TTL_DIRECTIVES = ['max-age', 's-maxage', 'stale-while-revalidate', 'stale-if-error'];
for (const rule of rules.filter((candidate) => globRegex(candidate.pattern).test(NEGOTIATED_PATH))) {
  const poisons = (name: string, value: string) => bad(`_headers rule ${rule.pattern} sets ${name}: ${value} on ${NEGOTIATED_PATH} — ${NEGOTIATED_PATH} serves HTML or markdown depending on Accept, and Cloudflare's cache ignores Vary, so a stored copy is handed to every client whatever it asked for: one agent request would leave the markdown homepage in the edge cache for browsers and Googlebot. ${NEGOTIATED_PATH} must keep revalidating (max-age=0)`);
  for (const { name, value } of rule.set) {
    const header = name.toLowerCase();
    // Expires is the weakest of these — Workers Assets' own max-age=0 outranks
    // it unless the rule replaces Cache-Control too — but it is still a TTL
    // written for /, and the rule that does both is one line away. `Expires: 0`
    // is the conventional spelling of "already stale" and is not a TTL.
    if (header === 'expires' && value.trim() !== '0') poisons(name, value);
    if (!TTL_HEADERS.includes(header)) continue;
    for (const directive of value.split(',')) {
      // Quotes are legal around a directive value (RFC 9111 §5.2.6), so they
      // are stripped rather than allowed to hide the number. Then: any
      // delta-seconds that is not zero, however it is spelled. The check used
      // to require digits only, which let `max-age=60.0` through (BUGS.md B4) —
      // RFC 9111's grammar is 1*DIGIT, so a strict cache ignores that directive
      // entirely, but "strict" is not a property the edge guarantees and some
      // implementations read the leading 60. The same argument covers `+600`
      // and `6e2`, so the test is "is this zero?" rather than a list of
      // spellings: a value that no cache honours costs a build on a header that
      // had no business being on / anyway, while a value one cache honours is
      // the whole finding.
      const ttl = directive.trim().match(/^([a-z-]+)\s*=\s*"?([^"]*)"?$/i);
      if (ttl && TTL_DIRECTIVES.includes(ttl[1].toLowerCase()) && Number(ttl[2]) !== 0) {
        poisons(name, value);
      }
    }
  }
}

// --- A2A Agent Card: /.well-known/agent-card.json (A2A 1.0, section 8.2). The
// card is a claim about /a2a, a Worker route with no file behind it, and the
// claims it makes — the binding, the protocol revision, the version, the
// skills — are each a constant in src/a2a.mts. Nothing at runtime compares the
// two, and a card whose skill ids or revision drift from the code reads as a
// working agent to every client until one calls it. So each is pinned here,
// along with the route: a card URL that run_worker_first does not send to the
// Worker is answered by the 404 page.
const AGENT_CARD = '.well-known/agent-card.json';
const A2A_SOURCE = 'src/a2a.mts';
if (!fs.existsSync(path.join(root, AGENT_CARD))) {
  bad(`${AGENT_CARD} is missing — /a2a has no card, so no agent can discover it`);
} else {
  const card = parseJson(AGENT_CARD);
  const a2aSource = (() => {
    try {
      return read(A2A_SOURCE);
    } catch (error) {
      bad(`${A2A_SOURCE} is missing, but ${AGENT_CARD} advertises it (${messageOf(error)})`);
      return '';
    }
  })();
  const a2aConstant = (name: string): string | undefined =>
    new RegExp(`export const ${name} = '([^']+)'`).exec(a2aSource)?.[1];
  const skillIds = (() => {
    const list = /export const SKILL_IDS = \[([^\]]*)\]/.exec(a2aSource);
    return list ? [...list[1].matchAll(/'([^']+)'/g)].map((match) => match[1]) : [];
  })();

  if (card) {
    for (const member of ['name', 'description', 'version']) {
      if (typeof card[member] !== 'string' || card[member].trim() === '') {
        bad(`${AGENT_CARD} has no ${member} — A2A requires it`);
      }
    }
    for (const member of ['defaultInputModes', 'defaultOutputModes']) {
      if (!Array.isArray(card[member]) || card[member].length === 0) {
        bad(`${AGENT_CARD} has no ${member} — A2A requires a non-empty list`);
      }
    }
    if (card.capabilities === null || typeof card.capabilities !== 'object' || Array.isArray(card.capabilities)) {
      bad(`${AGENT_CARD} has no capabilities object — A2A requires one`);
    } else {
      // Each true capability is a promise /a2a would have to keep; none is kept.
      for (const capability of ['streaming', 'pushNotifications', 'extendedAgentCard']) {
        if (card.capabilities[capability] === true) {
          bad(`${AGENT_CARD} claims capabilities.${capability}, which ${A2A_SOURCE} does not implement`);
        }
      }
    }

    const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
    if (interfaces.length === 0) {
      bad(`${AGENT_CARD} has no supportedInterfaces — a card with no service URL describes an agent no one can call`);
    }
    for (const [index, entry] of interfaces.entries()) {
      const where = `${AGENT_CARD} supportedInterfaces[${index}]`;
      if (entry?.protocolBinding !== 'JSONRPC') {
        bad(`${where} protocolBinding is ${JSON.stringify(entry?.protocolBinding)}, but ${A2A_SOURCE} implements the JSONRPC binding only`);
      }
      if (entry?.protocolVersion !== a2aConstant('PROTOCOL_VERSION')) {
        bad(`${where} protocolVersion is ${JSON.stringify(entry?.protocolVersion)}, but ${A2A_SOURCE} implements ${JSON.stringify(a2aConstant('PROTOCOL_VERSION'))} only`);
      }
      const route = typeof entry?.url === 'string' ? sameOriginPath(entry.url) : undefined;
      if (route === undefined || !entry.url.startsWith(`${SITE_ORIGIN}/`)) {
        bad(`${where} url is ${JSON.stringify(entry?.url)}, which is not an https URL on ${SITE_ORIGIN}`);
        continue;
      }
      if (route !== a2aConstant('A2A_PATH')) {
        bad(`${where} url names ${route}, but ${A2A_SOURCE} serves ${JSON.stringify(a2aConstant('A2A_PATH'))}`);
      }
      if (!workerRoutes.includes(route)) {
        bad(`${where} url names ${route}, but wrangler.jsonc run_worker_first does not route that path to the Worker — the asset router would answer it with the 404 page`);
      }
    }

    if (card.version !== a2aConstant('AGENT_VERSION')) {
      bad(`${AGENT_CARD} version ${JSON.stringify(card.version)} disagrees with AGENT_VERSION in ${A2A_SOURCE}`);
    }

    const skills = Array.isArray(card.skills) ? card.skills : [];
    for (const [index, skill] of skills.entries()) {
      for (const member of ['id', 'name', 'description']) {
        if (typeof skill?.[member] !== 'string' || skill[member].trim() === '') {
          bad(`${AGENT_CARD} skills[${index}] has no ${member} — A2A requires it`);
        }
      }
      if (!Array.isArray(skill?.tags) || skill.tags.length === 0) {
        bad(`${AGENT_CARD} skills[${index}] has no tags — A2A requires a non-empty list`);
      }
    }
    const cardSkillIds = skills.map((skill: { id?: unknown }) => skill?.id);
    if (!isDeepStrictEqual(cardSkillIds, skillIds)) {
      bad(`${AGENT_CARD} lists skills ${JSON.stringify(cardSkillIds)}, but ${A2A_SOURCE} SKILL_IDS is ${JSON.stringify(skillIds)} — the card and the router disagree about what this agent does`);
    }

    // Same-origin links in the card must be files that exist.
    for (const member of ['documentationUrl', 'iconUrl']) {
      if (typeof card[member] === 'string' && sameOriginPath(card[member]) !== undefined) {
        checkLocal(AGENT_CARD, card[member]);
      }
    }
  }
}

// --- _redirects: well-formed lines. Cloudflare consumes this file and issues
// the 301 before any asset is served, so a source needs no file behind it.
for (const line of redirects.split('\n')) {
  if (/^\s*(#|$)/.test(line)) continue;
  const [source, target, status, extra] = line.trim().split(/\s+/);
  if (!source?.startsWith('/') || !target || extra !== undefined
      || (status !== undefined && !['301', '302', '307', '308'].includes(status))) {
    bad(`_redirects: malformed line "${line.trim()}"`);
  }
}

// --- _redirects: every other spelling of a canonical URL redirects to it for
// good. Cloudflare's asset router sends /index.html, /index and /api to the
// page on its own (html_handling: auto-trailing-slash), but with a 307 —
// "temporary, keep asking for the old URL" — when the truth is that the page
// has exactly one address. A rule in _redirects fires before the router's own,
// and makes it a 301. The spellings are derived from ROUTED_PAGES, so a page
// added there is asked for its redirects here. The blog's index has the same
// three once there is a blog, and one pattern covers its posts.
const redirectRules = redirects.split('\n')
  .filter((line) => !/^\s*(#|$)/.test(line))
  .map((line) => line.trim().split(/\s+/));
for (const [file, , pathname] of [...ROUTED_PAGES, ...blogPages.filter(([, , pathname]) => pathname === '/blog/')]) {
  const sources = [
    `/${file}`,
    `/${file.replace(/\.html$/, '')}`,
    ...(pathname === '/' ? [] : [pathname.replace(/\/$/, '')]),
  ];
  for (const source of sources) {
    const rule = redirectRules.find(([from]) => from === source);
    if (!rule) {
      bad(`_redirects has no rule for ${source} — the asset router would redirect it to ${pathname} with a 307, which tells a crawler the move is temporary; add "${source} ${pathname} 301"`);
    } else if (rule[1] !== pathname || rule[2] !== '301') {
      bad(`_redirects sends ${source} to ${rule[1]} with ${rule[2] ?? 'no status (a 302)'} — it is another spelling of ${SITE_ORIGIN}${pathname} and must redirect there with a 301`);
    }
  }
}

const POST_REDIRECT = '/blog/*.html /blog/:splat 301';
if (blogPages.length > 0 && !redirectRules.some((rule) => rule.join(' ') === POST_REDIRECT)) {
  bad(`_redirects does not have "${POST_REDIRECT}" — the asset router would redirect a post's .html to its URL with a 307`);
}

// The not-found page is not in ROUTED_PAGES, and has two other spellings too.
for (const source of ['/404.html', '/404/']) {
  const rule = redirectRules.find(([from]) => from === source);
  if (!rule || rule[1] !== '/404' || rule[2] !== '301') {
    bad(`_redirects must send ${source} to /404 with a 301 — the asset router redirects it with a 307, which tells a crawler to keep asking for it`);
  }
}

// --- /api/* says what it allows, and lets any origin read it. A 405 from the
// asset router carries what _headers sets for the path, and nothing else says
// which methods work. Each JSON file is read from disk, so a new endpoint is
// asked for its rule here.
if (!headerRuleValues('/api/*')?.includes('Allow: GET, HEAD')) {
  bad('_headers "/api/*" rule does not set "Allow: GET, HEAD" — a 405 there would not say which methods work (RFC 9110, section 15.5.6)');
}
for (const name of fs.readdirSync(path.join(root, 'api')).filter((entry) => entry.endsWith('.json'))) {
  if (!headerRuleValues(`/api/${name}`)?.includes('Access-Control-Allow-Origin: *')) {
    bad(`_headers "/api/${name}" rule does not set "Access-Control-Allow-Origin: *" — a page on another origin could not read the public API`);
  }
}

// --- /404 says 404. The asset router serves 404.html at /404 as an ordinary
// page, with a 200, and src/worker.mts exists on that path only to put the
// right status on it. That branch is reachable only while run_worker_first
// lists the path: drop it from wrangler.jsonc and the Worker's own tests still
// pass, the deploy still succeeds, and the not-found page goes back to
// reporting success.
const notFoundRoute = (() => {
  try {
    return /^const NOT_FOUND_PATH = '([^']+)';$/m.exec(read('src/worker.mts'))?.[1];
  } catch {
    return undefined;
  }
})();
if (notFoundRoute === undefined) {
  bad('src/worker.mts does not declare NOT_FOUND_PATH — nothing puts a 404 on the not-found page when it is asked for by name, and this check has no path to look for in wrangler.jsonc');
} else if (!workerRoutes.includes(notFoundRoute)) {
  bad(`wrangler.jsonc run_worker_first does not route ${notFoundRoute} to the Worker — the asset router would serve the not-found page there with a 200`);
}

// --- The pages that get a nonce. Cloudflare adds a bot-detection script to
// every HTML page, with a ray id in it, so no hash can match; it copies a nonce
// from the CSP header when it finds one, and the Worker is what puts one there.
// That happens only on the paths run_worker_first sends it.
for (const [file, , pathname] of ROUTED_PAGES) {
  if (!workerRoutes.includes(pathname)) {
    bad(`wrangler.jsonc run_worker_first does not route ${pathname} to the Worker — ${file} would be served without a CSP nonce, and the script Cloudflare injects into it blocked`);
  }
}

// --- security.txt expires. RFC 9116 requires the date, and past it a reader is
// to treat the contact as stale. Nothing on the site changes that day, so CI
// says so ahead of time: a warning from 60 days out, a failure from 14.
// A date over a year away fails too: the RFC advises against it, and a mistyped
// year would keep this silent for decades.
const SECURITY_TXT = '.well-known/security.txt';
const DAY_MS = 86_400_000;
if (!fs.existsSync(path.join(root, SECURITY_TXT))) {
  bad(`${SECURITY_TXT} is missing — it is where a security report is told to go`);
} else {
  const expires = [...read(SECURITY_TXT).matchAll(/^Expires:(.*)$/gim)].map(([, value]) => value.trim());
  const [value = ''] = expires;
  const day = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.exec(value)?.[1];
  const expiry = Date.parse(value);
  // Date.parse reads February 30 as March 2, so the day is read back.
  const isDate = day !== undefined && !Number.isNaN(expiry) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
  const left = expiry - now;
  const daysLeft = Math.floor(left / DAY_MS);
  const renew = 'set Expires to a date less than a year ahead';
  if (expires.length !== 1) {
    bad(`${SECURITY_TXT} needs exactly one Expires line and has ${expires.length} (RFC 9116, section 2.5.5)`);
  } else if (!isDate) {
    bad(`${SECURITY_TXT} Expires is ${JSON.stringify(value)}, which is not an RFC 3339 date and time, such as 2027-05-18T05:00:00Z`);
  } else if (left <= 0) {
    bad(`${SECURITY_TXT} expired on ${value} — ${renew}`);
  } else if (left <= 14 * DAY_MS) {
    bad(`${SECURITY_TXT} expires in ${daysLeft} days, on ${value} — ${renew}`);
  } else if (left > 366 * DAY_MS) {
    bad(`${SECURITY_TXT} Expires is ${value}, more than 366 days away — ${renew}`);
  } else if (left <= 60 * DAY_MS) {
    warnings.push({ file: SECURITY_TXT, message: `Expires in ${daysLeft} days, on ${value}. From 14 days before, this fails the build: ${renew}.` });
  }
}

for (const { file, message } of warnings) console.log(`::warning file=${file}::${message}`);
if (errors.length > 0) {
  console.error(`✗ ${root}:`);
  for (const message of errors) console.error(`  - ${message}`);
  process.exit(1);
}
console.log('✓ site invariants hold (CSP parity + coverage + inline hashes, id contract, file references, canonical URLs, touch icons, talks markup, description length + parity, link-preview image, JSON-LD, auth.md discovery, linked entities, slide decks, markdown twin, new-tab links, open-source list, experience list, jobs + projects + blog in the JSON-LD, one URL per profile, llms.txt index, agent links, API catalog, ARD manifest, MCP server card, agent skills index, OAuth metadata, A2A agent card, HTML charset, _headers overlap, COOP, / stays uncacheable, _redirects syntax, permanent redirects, nonce routing, /api/ methods + CORS, /404 routing, security.txt expiry)');
