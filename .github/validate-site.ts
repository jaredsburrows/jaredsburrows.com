#!/usr/bin/env node
// Checks that the files of this site agree with each other. Neither node --check
// nor vnu compares one file with another, and most of these mistakes are
// invisible in a browser.
// Usage: node .github/validate-site.ts [site root] [current time]
'use strict';

// Built-ins come from require because these files are CommonJS. TypeScript types a
// bare require() in a .ts file as `any`, so each one is annotated.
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
if (Number.isNaN(now)) bad(`${process.argv[3]} is not a time this can read. Pass an ISO 8601 date and time, or nothing for the current time`);
// Returns undefined when what was thrown is not an Error.
const messageOf = (error: unknown): string => (error as Error).message;

const indexHtml = read('index.html');
const notFoundHtml = read('404.html');
const apiHtml = read('api/index.html');
const sitemapXml = read('sitemap.xml');
const headers = read('_headers');
const redirects = read('_redirects');
const robotsTxt = read('robots.txt');
const homeJs = read('static/js/home.js');
// The blog as build-blog.mts wrote it. Each page is served at its path without
// .html, and index.html at /blog/.
const blogPages = (fs.existsSync(path.join(root, 'blog')) ? fs.readdirSync(path.join(root, 'blog')) : [])
  .filter((name) => name.endsWith('.html'))
  .map((name): [file: string, html: string, pathname: string] =>
    [`blog/${name}`, read(`blog/${name}`), `/blog/${name.replace(/(?:^index)?\.html$/, '')}`]);

// --- CSP parity: _headers is the policy in production, and the meta tag mirrors
// it on GitHub Pages. The spec allows frame-ancestors only in the header.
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
      bad(`${where} has ${name} twice. A browser obeys the first and ignores the second. Keep one`);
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
  // One difference is required: where the header's script-src has hashes, the meta
  // tag has 'unsafe-inline'. Both policies apply, and the script Cloudflare injects
  // gets its nonce only from the header.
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
      bad(`CSP drift: ${name} differs. The meta tag should say [${header.join(' ')}], from _headers, and says [${meta.join(' ')}]`);
    }
  }
}

// --- CSP coverage: every external origin the site uses must be allowed by the
// right directive.
/**
 * @param source One CSP source expression, possibly a `*.` wildcard.
 */
const matchesSource = (origin: string, source: string) =>
  source === origin
  || (source.startsWith('https://*.') && origin.startsWith('https://')
      && origin.slice('https://'.length).endsWith(`.${source.slice('https://*.'.length)}`));

const requireCsp = (directive: string, origin: string, why: string) => {
  const sources = headerCsp.get(directive) ?? [];
  if (!sources.some((source) => matchesSource(origin, source))) {
    bad(`CSP: ${directive} does not allow ${origin} (${why})`);
  }
};

for (const [, origin] of homeJs.matchAll(/fetch\('(https:\/\/[^/']+)/g)) {
  requireCsp('connect-src', origin, 'home.js fetches it');
}
// Each of these is required only while home.js uses the host. The img-src hosts
// are the thumbnails shown when the page is opened from a file:// URL.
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

// --- Measurement CSP coverage: gtag.js sends hits to hosts that appear nowhere in
// the markup, so they are listed here. A `*.` source needs at least one label in
// front, so https://*.analytics.google.com does not cover analytics.google.com.
const measurementEndpoints = [
  ['https://www.google-analytics.com', 'gtag.js posts /g/collect there'],
  ['https://analytics.google.com', 'gtag.js posts /g/collect to the apex, which no *. wildcard covers'],
  ['https://stats.g.doubleclick.net', 'Google signals posts /g/collect there'],
  ['https://www.google.com', 'Google signals posts /g/collect and /ccm/collect there'],
];
// Required only while the page loads the tag. The URL is parsed, because a regex
// would also match notgoogletagmanager.com or the name in a query string. Every
// URL in the file is read, because GTM's loader builds its own in a script.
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

// --- Edge-injected CSP coverage: Cloudflare adds its Web Analytics beacon to the
// HTML it serves, so no file here mentions it. If Web Analytics is turned off for
// the zone, delete this block and both sources.
const edgeInjectedOrigins = [
  ['script-src', 'https://static.cloudflareinsights.com', 'Cloudflare injects beacon.min.js into proxied HTML'],
  ['connect-src', 'https://cloudflareinsights.com', 'the beacon posts RUM samples to its /cdn-cgi/rum'],
];
for (const [directive, origin, why] of edgeInjectedOrigins) {
  requireCsp(directive, origin, why);
}

// --- Embed referrer: YouTube's player fails without a referrer, so home.js sets
// referrerpolicy on its iframes. .github/embed-referrerpolicy.test.mts checks that
// in a real DOM. Don't add a text scan here: it cannot tell which code runs.

// --- HTML <-> JS contract: ids home.js looks up must exist in index.html.
for (const [, id] of homeJs.matchAll(/getElementById\('([^']+)'\)/g)) {
  if (!indexHtml.includes(`id="${id}"`)) {
    bad(`home.js targets #${id} but index.html has no id="${id}"`);
  }
}

const SITE_ORIGIN = 'https://jaredsburrows.com';

// --- Referenced local files must exist. References are resolved with the URL
// parser, as a browser does, and must stay inside this directory. Otherwise a
// path with `..` could match a file outside the site.
/**
 * Where in this directory a reference points. The file may not exist.
 * @param base Path of the page that has the reference. A relative reference
 *   resolves against it: `x.json` on /api/ is /api/x.json.
 * @returns The path, or the problem, worded to follow the reference.
 */
const resolveLocal = (reference: string, base = '/'): { target: string } | { problem: string } => {
  let url;
  try {
    url = new URL(reference, `${SITE_ORIGIN}${base}`);
  } catch {
    return { problem: 'which is not a URL any client can resolve' };
  }
  if (url.origin !== SITE_ORIGIN) {
    return { problem: `which resolves to ${url.origin}. This site can only serve its own origin` };
  }
  // Decode before the containment check: the URL parser leaves `%2e%2e%2f` alone,
  // and it only becomes `../` here.
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return { problem: 'whose path is not valid percent-encoding' };
  }
  const target = path.resolve(root, `.${pathname}`);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { problem: 'which escapes the site root. No client can fetch a path outside this origin' };
  }
  return { target };
};
/**
 * @param source File the reference was found in, for the message.
 * @returns The file, or undefined once the problem has been reported.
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
// An absolute URL on this origin names a local file too, as og:image does. The
// host is parsed and compared, because //jaredsburrows.com, HTTP://, another case
// or :443 all lead here, while jaredsburrows.com.evil.test does not.
const SITE_HOSTS = new Set([new URL(SITE_ORIGIN).host]);
// Matches `scheme://host` or `//host`. Other values are skipped, or text such as
// content="width=device-width" would be read as a file name. The URL parser treats
// a backslash as a slash in http(s) URLs, so this does too.
const AUTHORITY = /^(?:[a-z][a-z0-9+.-]*:)?[\\/]{2}[^\\/?#]*/i;
/** The path as written, or undefined when this is not an absolute URL on this origin. */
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
  // Return it as written, so that checkLocal reports what the author typed and does
  // its own containment check.
  const rest = reference.slice(authority[0].length);
  // A rest that starts with two slashes would parse as another host, so return the
  // whole reference.
  return /^[\\/]{2}/.test(rest) ? reference : (rest || '/');
};
// A loop and not recursion: JSON.parse accepts nesting deep enough to overflow the
// stack, which would stop every check after this one.
const MAX_JSON_LD_DEPTH = 64;
/** Checks every same-origin URL in parsed JSON. */
const checkSameOriginUrls = (source: string, value: unknown) => {
  const queue: Array<[unknown, number]> = [[value, 0]];
  for (let i = 0; i < queue.length; i += 1) {
    const [node, depth] = queue[i];
    if (typeof node === 'string') {
      const reference = sameOriginPath(node);
      if (reference !== undefined && reference !== '/') checkLocal(source, reference);
    } else if (node !== null && typeof node === 'object') {
      if (depth >= MAX_JSON_LD_DEPTH) {
        bad(`${source} nests more than ${MAX_JSON_LD_DEPTH} levels deep. No consumer reads structured data that deep and nothing hand-written comes near it, so the block is malformed and the rest of it was not walked`);
        return;
      }
      for (const item of Object.values(node)) queue.push([item, depth + 1]);
    }
  }
};
/**
 * Removes comments as a browser reads them: each ends at the first `-->`, and one
 * that never ends hides the rest. Keep this to one pass. A second would remove
 * markup that a browser renders.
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
/** HTML or XML with its comments removed. */
const withoutComments = (markup: string): string => scanComments(markup).text;
// The checks below skip comments. A file whose comments a browser might split
// differently fails here.
for (const [file, markup] of [
  ['index.html', indexHtml],
  ['404.html', notFoundHtml],
  ['api/index.html', apiHtml],
  ...blogPages,
  ['sitemap.xml', sitemapXml],
]) {
  const { text, unterminated } = scanComments(markup);
  if (unterminated || text.includes('<!--')) {
    bad(`${file} has nested, overlapping or unterminated comment markers, which this check cannot read. Rewrite the comment so that each <!-- has its own -->`);
  }
}
/** Every start tag outside a comment. A `>` in a quoted value does not end one. */
const startTags = (html: string): string[] =>
  [...withoutComments(html).matchAll(/<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi)].map(([tag]) => tag);
/**
 * The value of one attribute in a start tag, or undefined. Reads double-quoted,
 * single-quoted and bare values, and ignores text inside another value.
 */
const attributeOf = (tag: string, name: string): string | undefined =>
  attributesOf(tag).find(([key]) => key === name)?.[1];
/** Every attribute in a start tag, name lower-cased, in order. */
const attributesOf = (tag: string): Array<[name: string, value: string | undefined]> => {
  const attributes = tag.replace(/^<[^\s/>]+/, '').matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g);
  return [...attributes].map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]);
};

// --- Inline scripts and styles run only if the CSP has their SHA-256. Any edit, even
// one space, needs a new hash, and an old hash keeps trusting code that is gone.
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
// The other sources allowed, as a list, because data:, https: or another hash would
// also let in code from elsewhere. Keywords must be in lower case here, though a
// browser accepts any case.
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
        bad(`_headers CSP ${directive} is missing ${hash}. An inline <${name}> in ${file} is blocked in production without it. It starts: ${JSON.stringify(body.trim().slice(0, 60))}`);
      }
    }
  }
  for (const source of sources) {
    if (needed.has(source) || CODE_SOURCES[name].includes(source)) continue;
    if (source.startsWith("'sha256-")) {
      bad(`_headers CSP ${directive} lists ${source}, which matches no inline <${name}> on any page. Remove it`);
    } else {
      bad(`_headers CSP ${directive} lists ${source}. Inline code is allowed by hash alone (src/worker.mts adds the one nonce, new per response), and other files only from ${CODE_SOURCES[name].join(', ')}. For a new host, add it to CODE_SOURCES as well`);
    }
  }
  for (const override of [`${directive}-elem`, `${directive}-attr`]) {
    if (headerCsp.has(override)) {
      bad(`_headers CSP sets ${override}, which overrides ${directive} and so the hashes in it. Remove it`);
    }
  }
}
// A CSP hash covers an element, not an attribute, so these never work.
for (const [file, html] of HTML_PAGES) {
  for (const tag of startTags(html)) {
    for (const [name] of attributesOf(tag)) {
      if (name === 'style' || name.startsWith('on')) {
        bad(`${file} has a ${name} attribute, which the CSP blocks: ${tag}`);
      }
    }
  }
}
// Each page with the path its relative references resolve against. 404.html is
// served at any depth, so the check after the blog links bans relative ones there.
for (const [file, html, base] of [
  ['index.html', indexHtml, '/'],
  ['404.html', notFoundHtml, '/'],
  ['api/index.html', apiHtml, '/api/'],
  ...blogPages,
]) {
  // content="" is usually text, so only its absolute URLs count.
  for (const [, attribute, value] of html.matchAll(/(src|href|content)="([^"]+)"/g)) {
    const reference = sameOriginPath(value) ?? (attribute === 'content' ? undefined : value);
    if (reference === undefined || /^(https?:|mailto:|#|data:)/.test(reference) || reference === '/') continue;
    checkLocal(file, reference, base);
  }
}
// A link within a blog page must name an id there. Rewording a heading changes its id.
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
// A relative reference on 404.html resolves against the missing URL, so
// href="static/css/home.css" works at /gone and breaks at /a/b.
for (const tag of startTags(notFoundHtml)) {
  for (const attribute of ['src', 'href']) {
    const value = attributeOf(tag, attribute);
    if (value === undefined || /^(?:[a-z][a-z0-9+.-]*:|[\\/#])/i.test(value)) continue;
    bad(`404.html is served at any depth, so its ${attribute} ${JSON.stringify(value)} resolves against the missing URL and breaks below the root. Write it root-relative, starting with /`);
  }
}
// These pages name a touch icon, and the 404 page says whose site it is.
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

// --- Canonical URLs: Cloudflare serves one file at several URLs, and the canonical
// tells a crawler they are one page. The canonical, og:url and sitemap.xml must agree.
const ROUTED_PAGES: Array<[file: string, html: string, pathname: string]> = [
  ['index.html', indexHtml, '/'],
  ['api/index.html', apiHtml, '/api/'],
];
// Blog requests don't go through the Worker, so the nonce check at the end of this
// file reads ROUTED_PAGES alone.
const INDEXABLE_PAGES = [...ROUTED_PAGES, ...blogPages];
const sitemapLocs = [...withoutComments(sitemapXml).matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, loc]) => loc.trim());
for (const [file, html, pathname] of INDEXABLE_PAGES) {
  const expected = `${SITE_ORIGIN}${pathname}`;
  const tags = startTags(html);
  const canonicals = tags
    .filter((tag) => /^<link\b/i.test(tag) && attributeOf(tag, 'rel')?.toLowerCase() === 'canonical')
    .map((tag) => attributeOf(tag, 'href'));
  if (canonicals.length !== 1) {
    bad(`${file} has ${canonicals.length} <link rel="canonical"> elements. It needs exactly one, naming ${expected}, or a crawler is left to guess which of the URLs this file answers at is the page`);
  } else if (canonicals[0] !== expected) {
    bad(`${file} canonical is ${JSON.stringify(canonicals[0])}, but the page is served at ${expected}. It would tell crawlers to index a different URL in its place`);
  }
  const ogUrls = tags
    .filter((tag) => /^<meta\b/i.test(tag) && attributeOf(tag, 'property')?.toLowerCase() === 'og:url')
    .map((tag) => attributeOf(tag, 'content'));
  if (ogUrls.length !== 1) {
    bad(`${file} has ${ogUrls.length} og:url meta elements. It needs exactly one, naming ${expected}, so a shared link unfurls as this page`);
  } else if (ogUrls[0] !== expected) {
    bad(`${file} og:url is ${JSON.stringify(ogUrls[0])}, but its canonical URL is ${expected}. A shared link would unfurl as a different page`);
  }
  // X reads its own tags for the same two facts.
  for (const [name, value] of [['twitter:url', expected], ['twitter:domain', new URL(SITE_ORIGIN).host]]) {
    const values = tags
      .filter((tag) => /^<meta\b/i.test(tag) && attributeOf(tag, 'name')?.toLowerCase() === name)
      .map((tag) => attributeOf(tag, 'content'));
    if (values.length !== 1 || values[0] !== value) {
      bad(`${file} ${name} is ${JSON.stringify(values)}. It needs exactly one, saying ${value}`);
    }
  }
  if (!sitemapLocs.includes(expected)) {
    bad(`sitemap.xml does not list ${expected}. ${file} declares itself canonical there, and the sitemap is how a crawler is asked to fetch it`);
  }
}
for (const loc of sitemapLocs) {
  if (!INDEXABLE_PAGES.some(([, , pathname]) => loc === `${SITE_ORIGIN}${pathname}`)) {
    bad(`sitemap.xml lists ${loc}, which is not the canonical URL of any page checked here. Add the page to ROUTED_PAGES in validate-site.ts, or drop the entry`);
  }
}

// --- The link-preview image matches its tags. A scraper trusts the declared size
// before it fetches the image, and crops a narrow image in the large card.
for (const [file, html, pathname] of INDEXABLE_PAGES) {
  const metaTags = startTags(html).filter((tag) => /^<meta\b/i.test(tag));
  const metaContent = (attribute: string, name: string): string | undefined => {
    const tag = metaTags.find((candidate) => attributeOf(candidate, attribute)?.toLowerCase() === name);
    return tag === undefined ? undefined : attributeOf(tag, 'content');
  };
  const image = metaContent('property', 'og:image');
  if (image === undefined) {
    bad(`${file} has no og:image. A shared link to ${SITE_ORIGIN}${pathname} previews with no picture`);
    continue;
  }
  if (metaContent('name', 'twitter:image') !== image) {
    bad(`${file} twitter:image is not its og:image. One picture is named in two tags and they disagree\n      og:image:      ${image}\n      twitter:image: ${metaContent('name', 'twitter:image')}`);
  }
  // The reference check above skips other origins and accepts a directory, so both are
  // reported here.
  const reference = sameOriginPath(image);
  if (reference === undefined) {
    bad(`${file} og:image is ${image}, which is not an absolute URL on ${SITE_ORIGIN}. A scraper needs an absolute URL, and this check can only measure a file in this tree`);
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
  // statSync can still throw here, for a null byte, a very long name or a symlink loop.
  try {
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
      bad(`${file} og:image is ${image}, which is not a file this site serves. A shared link would preview with no picture`);
      continue;
    }
    size = imageSize(target);
  } catch (error) {
    bad(`${file} og:image is ${image}, which could not be read: ${messageOf(error)}`);
    continue;
  }
  if (!size) {
    bad(`${file} og:image is ${image}, but ${name} is not a PNG or JPEG this check can measure. A link preview needs a raster image`);
    continue;
  }
  const declared = `${metaContent('property', 'og:image:width')}×${metaContent('property', 'og:image:height')}`;
  if (declared !== `${size.width}×${size.height}`) {
    bad(`${file} declares og:image as ${declared}, but ${name} is ${size.width}×${size.height}. A scraper lays the preview out from the declared size before it fetches the image`);
  }
  if (metaContent('name', 'twitter:card') === 'summary_large_image' && size.width < size.height * 1.5) {
    bad(`${file} asks for summary_large_image, but ${name} is ${size.width}×${size.height}. The large card is a wide frame (about 1.91:1), so this image would be cropped to fit or shown as the small card instead`);
  }
}

// --- JSON-LD: no browser renders it and vnu does not read it, so a mistake shows up
// only when search engines drop the block. Every block is checked. Read the parsed
// object and not the text, because HTML comments nearby mention fields too.
/** Compares the host, because https://schema.org.example.com contains the name too. */
const namesSchemaOrg = (context: unknown) => [context].flat().some((value) => {
  if (typeof value !== 'string') return false;
  try {
    return ['schema.org', 'www.schema.org'].includes(new URL(value).host);
  } catch {
    return false;
  }
});
// The block match below ends at `</script>`, but a browser also ends the element at
// `</script` followed by a space or a slash. `<!--` followed by `<script` stops
// `</script>` from ending it. `-->` and `--!>` both end a comment. JSON-LD needs none
// of these: write `<\/script`.
// See https://html.spec.whatwg.org/multipage/parsing.html#script-data-state
const SCRIPT_BREAKOUT = /<\/script[\s/>]|<!--|--!?>/i;
/** The nodes of the homepage's JSON-LD @graph. */
const homepageEntities: any[] = [];
for (const [file, html] of [['index.html', indexHtml], ['404.html', notFoundHtml], ...blogPages]) {
  const blocks = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  blocks.forEach(([, body], index) => {
    const name = `${file} JSON-LD block ${index + 1}`;
    if (SCRIPT_BREAKOUT.test(body)) {
      bad(`${name} contains a sequence that ends the script element early: \`</script\` followed by whitespace, \`/\` or \`>\`, or an HTML comment marker. So a browser stops reading JSON there and parses the rest as markup; write \`<\\/script\` inside the JSON string instead, which unescapes to the same text`);
      return;
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch (error) {
      bad(`${name} is not valid JSON: ${messageOf(error)}. Search engines drop the whole block, and the page still looks perfect`);
      return;
    }
    // A throw here would stop every check after this loop.
    try {
      for (const node of Array.isArray(data) ? data : [data]) {
        if (!namesSchemaOrg(node?.['@context'])) {
          bad(`${name} has @context ${JSON.stringify(node?.['@context'] ?? null)}. It must resolve to the schema.org host (a lookalike like schema.org.org parses fine and means nothing) or every field in the block is unrecognized vocabulary`);
        }
      }
      checkSameOriginUrls(name, data);
      if (file === 'index.html' && Array.isArray(data?.['@graph'])) homepageEntities.push(...data['@graph']);
    } catch (error) {
      bad(`${name} could not be validated: ${messageOf(error)}`);
    }
  });
}

// --- RFC 9727 API catalog. The catalog, api/openapi.json and api/talks.json repeat
// facts from other files.
/** Parsed JSON, or undefined once the problem has been reported. */
const parseJson = (name: string): any => {
  try {
    return JSON.parse(read(name));
  } catch (error) {
    bad(`${name} is not valid JSON: ${messageOf(error)}`);
    return undefined;
  }
};

// talks.js is the file people edit, and api/talks.json is the copy the API serves.
// Parsed data is compared, so formatting does not matter.
let talksFromJs: any;
try {
  // talks.js is a browser script that assigns to `window`.
  (global as any).window = {};
  require(path.join(root, 'static/js/talks.js'));
  talksFromJs = (global as any).window.TALKS;
} catch (error) {
  bad(`static/js/talks.js failed to load: ${messageOf(error)}`);
}
const talksJson = parseJson('api/talks.json');
if (talksFromJs && talksJson && !isDeepStrictEqual(talksJson.talks, talksFromJs)) {
  bad('api/talks.json is out of sync with static/js/talks.js. The homepage and the API would disagree about the talks');
}

// --- Talks in the markup. index.html has every talk as HTML, for readers without
// JavaScript and for crawlers. It is written by hand, so this renders talks.js and
// requires exactly that text. A failure prints the block to paste.
//
// home.js reads this markup: data-youtube and data-speakerdeck are the ids for the
// players, and .tt is their title. It also replaces the talk-row span with a button,
// which would do nothing before the script runs.
//
// The <noscript> links name their talk and venue, because two talks share a title and
// a screen reader lists links without context. Keep the whitespace between the date,
// title and venue, or a screen reader runs them together. The plus sign is
// aria-hidden because aria-expanded already says it.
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
// The indentation of <div id="talks-list"> in index.html. Dates are zero-padded, so
// they sort as strings.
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
    // validate-talks.ts explains a malformed entry. Here it must not stop the other checks.
    bad(`static/js/talks.js could not be rendered as markup: ${messageOf(error)}. node .github/validate-talks.ts says which entry is malformed`);
  }
  // Without comments, so that a list inside one does not count.
  const liveHtml = withoutComments(indexHtml);
  if (rendered !== undefined && !liveHtml.includes(rendered)) {
    bad(`index.html: the talks list is not what static/js/talks.js renders to. A reader without JavaScript, and every crawler that runs none, would be shown different talks from the ones the site publishes. Replace the whole <div id="talks-list"> element in index.html with exactly this:\n${rendered}`);
  }
  // home.js looks only inside #talks-list, so a .talk outside it would not open.
  const rows = startTags(liveHtml).filter((tag) => attributeOf(tag, 'class')?.split(/\s+/).includes('talk')).length;
  if (rows !== talksFromJs.length) {
    bad(`index.html has ${rows} elements with class="talk", but static/js/talks.js has ${talksFromJs.length} talks. The page would show a talk the site does not publish, or miss one it does`);
  }
}

// --- The homepage's structured data is one @graph linked by @id. A typo in an @id is
// still valid JSON-LD but describes someone else. Only @graph is read, because a
// consumer may not follow an @id into another script block.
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
    bad(`index.html JSON-LD has no ${type} whose ${member} is ${JSON.stringify(expected)}. The Person, WebSite, ProfilePage and slide decks are linked by @id inside one @graph, and a missing or misspelled one leaves them describing unrelated things`);
  }
}
// The full name, for searches that use it. It is not in the visible text.
const FULL_NAME = 'Jared Scott Burrows';
if (!homepageEntities.some((node) => node?.['@type'] === 'Person' && node.alternateName === FULL_NAME)) {
  bad(`index.html JSON-LD has no Person whose alternateName is ${JSON.stringify(FULL_NAME)}`);
}
// Each deck's public page on Speaker Deck, by the id in talks.ts. /player/ is only the
// embed. The address comes from the deck's title there and not from the id, so a new
// deck needs a line here.
const DECK_PAGES: Record<string, string> = {
  '0ed2bc571973430abe73af6c1d82e7cf': 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gdg-san-francisco-meetup',
  f87003a516e24a9fb11fcc119e535450: 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gradle-summit-2017',
  '4206b3835eb141ba84cb91cb95cef7f6': 'https://speakerdeck.com/jaredsburrows/make-your-build-great-again-droidconsf-2017',
};
// One node per slide deck, described by its newest talk. Decks are told apart by id,
// because two share a title. The type is not Event, which is for events people can
// still book. There is no datePublished, because the upload date is not recorded here.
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
    bad(`.github/validate-site.ts: DECK_PAGES has no page for the slide deck ${talk.speakerdeck} of ${JSON.stringify(talk.title)}. Add its public https://speakerdeck.com/jaredsburrows/... address there, then run this again for the JSON-LD to paste`);
  }
  // Without every page there is no right block to print.
  if (unlisted.length === 0 && !isDeepStrictEqual(homepageEntities.filter((node) => node?.['@type'] === 'PresentationDigitalDocument'), decks)) {
    bad(`index.html: the slide decks in the JSON-LD @graph are not what static/js/talks.js renders to. A search engine would be told about different talks from the ones on the page. Replace the PresentationDigitalDocument nodes with exactly this:\n${graphBlock(decks)}`);
  }
}

const catalog = parseJson('.well-known/api-catalog');
if (catalog && !Array.isArray(catalog.linkset)) {
  bad('.well-known/api-catalog has no linkset array (RFC 9727 Section 4.2)');
} else if (catalog) {
  catalog.linkset.forEach((entry: any, index: number) => {
    const name = `.well-known/api-catalog entry ${index + 1}`;
    if (typeof entry.anchor !== 'string' || !entry.anchor.startsWith('https://')) {
      bad(`${name} has no anchor. Nothing says which API its links describe`);
    }
    // Only hrefs are checked. An anchor does not have to be fetchable.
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

// RFC 9727 Section 6.2 requires application/linkset+json. The file has no extension,
// so Cloudflare cannot infer a type and _headers must set it.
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

// Every path in the OpenAPI description must have a file.
const openapi = parseJson('api/openapi.json');
for (const endpoint of Object.keys(openapi?.paths ?? {})) {
  if (!fs.existsSync(path.join(root, endpoint.replace(/^\//, '')))) {
    bad(`api/openapi.json describes ${endpoint} but no file serves it`);
  }
}

// --- ARD capability manifest, published at two paths: /.well-known/ard.json in spec
// v0.91, and /.well-known/ai-catalog.json, which scanners still read.
const ARD_PATHS = ['.well-known/ai-catalog.json', '.well-known/ard.json'];
// The entry that tells an agent whether it needs credentials. An agent that reads only
// the manifest would not find the link in llms.txt.
const AUTH_CATALOG_ID = 'urn:air:jaredsburrows.com:policy:auth';
const AUTH_MD_PATH = '/auth.md';
const ardText = new Map();
for (const name of ARD_PATHS) {
  try {
    ardText.set(name, read(name));
  } catch (error) {
    bad(`${name} is missing. The ARD manifest is published at both well-known paths (${messageOf(error)})`);
  }
}

const [aiCatalogPath, ardPath] = ARD_PATHS;
if (ardText.size === ARD_PATHS.length && ardText.get(aiCatalogPath) !== ardText.get(ardPath)) {
  bad(`${aiCatalogPath} and ${ardPath} are not byte-identical. Edit ${aiCatalogPath} and copy it to ${ardPath} in the same commit`);
}

// Both files are parsed, because two identical copies can both be broken.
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
    // ARD Section 4.3: an entry has a url or inline data, and not both.
    const hasUrl = typeof entry.url === 'string';
    const hasData = entry.data !== undefined;
    if (hasUrl === hasData) {
      bad(`${label} must have exactly one of url or data (ARD Section 4.3) but has ${hasUrl ? 'both' : 'neither'}`);
    }
    const reference = hasUrl ? sameOriginPath(entry.url) : undefined;
    if (reference !== undefined) checkLocal(label, reference);
  });

  const authEntry = manifest.entries.find((entry: any) => entry.identifier === AUTH_CATALOG_ID);
  if (!authEntry) {
    bad(`${name} has no ${AUTH_CATALOG_ID} entry. The authentication policy is then discoverable only by crawling prose, and an agent that reads this manifest instead never learns whether it needs a credential`);
  } else if (sameOriginPath(authEntry.url ?? '') !== AUTH_MD_PATH) {
    bad(`${name}'s ${AUTH_CATALOG_ID} entry points at ${JSON.stringify(authEntry.url)} rather than ${AUTH_MD_PATH}`);
  }
}

// robots.txt points to the manifest too. Parsers ignore directives they don't know, so
// nothing else would report a typo.
for (const [, declared] of robotsTxt.matchAll(/^[ \t]*Agentmap:[ \t]*(\S+)[ \t]*$/gim)) {
  const reference = sameOriginPath(declared);
  if (reference !== undefined) checkLocal('robots.txt Agentmap', reference);
}

// --- MCP server card. One document at three paths describes the server in src/mcp.mts,
// and the manifest links to it.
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
    bad(`${name} is missing. The server card is published at all three paths (${messageOf(error)})`);
  }
}

const [canonicalCard] = CARD_PATHS;
for (const name of CARD_PATHS.slice(1)) {
  if (cardText.has(name) && cardText.has(canonicalCard) && cardText.get(name) !== cardText.get(canonicalCard)) {
    bad(`${name} and ${canonicalCard} are not byte-identical. Edit ${canonicalCard} and copy it to the other paths in the same commit`);
  }
}

// Read as text, because this file is CommonJS and mcp.mts is an ES module.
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
      bad(`${canonicalCard} endpoint ${JSON.stringify(card.endpoint)} disagrees with remotes[0].url ${JSON.stringify(remote?.url)}. The two shapes must state the same endpoint`);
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

// The first path has no extension, so Cloudflare sends no type for it. The .json copies
// would be served as application/json.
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

// SEP-2127: a client finds the card through the manifest entry, by its media type.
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

// Redirects run before the Worker, so a rule for /mcp would hide the endpoint.
for (const line of redirects.split('\n')) {
  const [from] = line.trim().split(/\s+/);
  if (from === '/mcp' || from === '/mcp/') {
    bad(`_redirects sends ${from} elsewhere, which would shadow the MCP endpoint the server card advertises`);
  }
}

// --- Agent Skills index (Agent Skills Discovery RFC v0.2.0). It lists each skill with
// the SHA-256 of its file, and a client must reject a skill whose hash differs. So any
// edit to a SKILL.md needs a new digest here. The skill also repeats tool names, the
// protocol version and URLs, and those are checked too.
const SKILLS_INDEX = '.well-known/agent-skills/index.json';
const SKILLS_SCHEMA = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';
const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_DESCRIPTION_MAX = 1024;

if (!fs.existsSync(path.join(root, SKILLS_INDEX))) {
  bad(`${SKILLS_INDEX} is missing. It is the one place an agent looks to learn which skills this origin publishes`);
} else {
  const skillsIndex = parseJson(SKILLS_INDEX);
  // undefined means parseJson has already reported it. null, an array or a string is
  // valid JSON but not an index.
  if (skillsIndex !== undefined && (skillsIndex === null || typeof skillsIndex !== 'object' || Array.isArray(skillsIndex))) {
    bad(`${SKILLS_INDEX} is not a JSON object with $schema and skills members`);
  } else if (skillsIndex !== undefined) {
    // A client ignores the whole index if it does not know the $schema.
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
          bad(`${label} has name ${JSON.stringify(name)}. A skill name is 1-64 characters of lowercase letters, digits and single hyphens, with no hyphen first or last`);
        } else if (listed.has(name)) {
          bad(`${label} repeats the name ${JSON.stringify(name)}. A client keys skills by name, so one of the two is unreachable`);
        } else {
          listed.add(name);
        }
        // The RFC also allows "archive", but this check cannot read a SKILL.md inside one.
        if (skill?.type !== 'skill-md') {
          bad(`${label} has type ${JSON.stringify(skill?.type)}. Only "skill-md" is checked here, and an entry this file cannot read is an entry nothing keeps honest`);
        }
        const description = skill?.description;
        if (typeof description !== 'string' || description.trim() === '' || description.length > SKILL_DESCRIPTION_MAX) {
          bad(`${label} needs a description of 1-${SKILL_DESCRIPTION_MAX} characters. It is all an agent reads when deciding whether to load the skill`);
        }
        if (typeof skill?.url !== 'string') {
          bad(`${label} has no url, so there is no artifact to fetch`);
          return;
        }
        // A relative url resolves against the index's own URL (RFC 3986).
        let artifact;
        try {
          artifact = new URL(skill.url, `${SITE_ORIGIN}/${SKILLS_INDEX}`);
        } catch {
          bad(`${label} url ${JSON.stringify(skill.url)} is not a URL any client can resolve`);
          return;
        }
        // The RFC allows any host, but only a local file can be hashed here.
        if (artifact.origin !== SITE_ORIGIN) {
          bad(`${label} url resolves to ${artifact.origin}. The digest can only be checked against a file in this tree, so the artifact has to be served from ${SITE_ORIGIN}`);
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
        // The RFC hashes the raw bytes. .gitattributes keeps line endings as LF, so these are
        // the bytes Cloudflare serves.
        const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
        if (skill.digest !== digest) {
          bad(`${label} digest is ${JSON.stringify(skill.digest)} but ${artifact.pathname} hashes to "${digest}". A client that verifies the digest (the RFC makes it a MUST) rejects the skill, so update the index in the same commit as the file`);
        }

        // The frontmatter repeats the name and description. Keep its values unquoted, because
        // they are compared as plain text.
        const skillMd = bytes.toString('utf8');
        const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skillMd);
        if (!frontmatter) {
          bad(`${artifact.pathname} does not open with a YAML frontmatter block ("---" on the first line). A SKILL.md with no name and description is not a skill a client can load`);
          return;
        }
        const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(frontmatter[1])?.[1];
        if (field('name') !== name) {
          bad(`${artifact.pathname} frontmatter name ${JSON.stringify(field('name'))} disagrees with ${JSON.stringify(name)} in ${SKILLS_INDEX}`);
        }
        if (field('description') !== description) {
          bad(`${artifact.pathname} frontmatter description disagrees with the one in ${SKILLS_INDEX}. The same sentence is written twice and one copy has drifted (keep it a plain, unquoted YAML value)`);
        }

        // URLs in code blocks count here, because they are the requests an agent will make.
        // The MCP endpoint is a Worker route with no file, so it is compared as a whole URL.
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

        if (documentsMcp) {
          if (protocolVersion && !skillMd.includes(`\`${protocolVersion}\``)) {
            bad(`${artifact.pathname} documents ${MCP_ENDPOINT} without naming \`${protocolVersion}\`, the only protocol revision src/mcp.mts implements`);
          }
          for (const tool of exportedTools) {
            if (!skillMd.includes(`\`${tool}\``)) {
              bad(`${artifact.pathname} documents ${MCP_ENDPOINT} without naming \`${tool}\`, a tool src/mcp.mts exports. The skill has fallen behind the server`);
            }
          }
        }
      });
    }
  }
}

// --- OAuth metadata (RFC 9728 and RFC 8414). Nothing on this origin needs credentials,
// and these documents say so: the lists and the key set are empty, and src/oauth.mts
// refuses every request. Don't fill a list in to make it look complete, because a
// client would then try a flow that cannot work.
//
// The names below avoid "OAuth" because CodeQL takes such names for credentials and
// reports every message printed here.
const RESOURCE_METADATA = '.well-known/oauth-protected-resource';
const ISSUER_METADATA = '.well-known/oauth-authorization-server';
const ENDPOINT_SOURCE = 'src/oauth.mts';

/** Parsed metadata, or undefined once the problem has been reported. */
const metadataDocument = (name: string): Record<string, unknown> | undefined => {
  if (!fs.existsSync(path.join(root, name))) {
    bad(`${name} is missing. /auth.md and the other OAuth document both point at it`);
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

// A missing list does not mean "none". RFC 8414 reads a missing grant_types_supported
// as ["authorization_code", "implicit"], so an explicit [] is required.
const requireEmptyList = (name: string, document: Record<string, unknown>, member: string, meaning: string) => {
  const value = document[member];
  if (!Array.isArray(value)) {
    bad(`${name} must state ${member} as an explicit empty array. Left out, a client assumes a default rather than "none", and this origin ${meaning}`);
  } else if (value.length > 0) {
    bad(`${name} lists ${member} ${JSON.stringify(value)}, but this origin ${meaning}. An entry here advertises something no request can ever use`);
  }
};

const resourceMetadata = metadataDocument(RESOURCE_METADATA);
const issuerMetadata = metadataDocument(ISSUER_METADATA);

// Both RFCs (section 3.3 in each) tell a client to discard a document whose identifier
// is not the origin it was fetched from.
if (resourceMetadata && resourceMetadata.resource !== SITE_ORIGIN) {
  bad(`${RESOURCE_METADATA} has resource ${JSON.stringify(resourceMetadata.resource)}, but it is served for ${SITE_ORIGIN}. RFC 9728 tells a client to discard metadata whose resource is not the one it asked about`);
}
if (issuerMetadata && issuerMetadata.issuer !== SITE_ORIGIN) {
  bad(`${ISSUER_METADATA} has issuer ${JSON.stringify(issuerMetadata.issuer)}, but it is served for ${SITE_ORIGIN}. RFC 8414 tells a client to discard metadata whose issuer is not the one it asked about`);
}
if (resourceMetadata && issuerMetadata && !isDeepStrictEqual(resourceMetadata.authorization_servers, [issuerMetadata.issuer])) {
  bad(`${RESOURCE_METADATA} lists authorization_servers ${JSON.stringify(resourceMetadata.authorization_servers)}, which is not exactly the issuer in ${ISSUER_METADATA}. The first document sends a client to an authorization server the second does not describe`);
}

if (resourceMetadata) {
  requireEmptyList(RESOURCE_METADATA, resourceMetadata, 'scopes_supported', 'has no scopes, because nothing here is protected');
  requireEmptyList(RESOURCE_METADATA, resourceMetadata, 'bearer_methods_supported', 'reads no bearer token from any request');
}

// The paths wrangler.jsonc sends to the Worker. Read as text, because the file is JSONC.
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
  requireEmptyList(ISSUER_METADATA, issuerMetadata, 'grant_types_supported', 'grants nothing: /oauth/token refuses every request');
  requireEmptyList(ISSUER_METADATA, issuerMetadata, 'response_types_supported', 'authorizes nothing: /oauth/authorize refuses every request');
  requireEmptyList(ISSUER_METADATA, issuerMetadata, 'scopes_supported', 'has no scopes, because nothing here is protected');

  // Every *_endpoint in the document is checked. A static file cannot be one, because
  // the asset router answers POST with a 405 and not an OAuth error.
  const endpoints = Object.entries(issuerMetadata).filter(([member]) => member.endsWith('_endpoint'));
  for (const required of ['authorization_endpoint', 'token_endpoint']) {
    if (typeof issuerMetadata[required] !== 'string') {
      bad(`${ISSUER_METADATA} has no ${required}. The document describes an authorization server without saying where it is`);
    }
  }
  for (const [member, value] of endpoints) {
    const route = typeof value === 'string' ? sameOriginPath(value) : undefined;
    if (route === undefined) {
      bad(`${ISSUER_METADATA} ${member} is ${JSON.stringify(value)}, which is not a URL on ${SITE_ORIGIN}. This site can only answer for its own origin`);
      continue;
    }
    if (!workerRoutes.includes(route)) {
      bad(`${ISSUER_METADATA} names ${member} ${route}, but wrangler.jsonc run_worker_first does not route that path to the Worker. The asset router would answer it with the 404 page`);
    }
    if (!endpointSource.includes(`'${route}'`)) {
      bad(`${ISSUER_METADATA} names ${member} ${route}, but ${ENDPOINT_SOURCE} does not handle that path. The metadata would advertise an endpoint nothing answers`);
    }
  }

  // No tokens are signed here, so the key set must be empty.
  const jwksPath = typeof issuerMetadata.jwks_uri === 'string' ? sameOriginPath(issuerMetadata.jwks_uri) : undefined;
  if (jwksPath === undefined) {
    bad(`${ISSUER_METADATA} jwks_uri is ${JSON.stringify(issuerMetadata.jwks_uri)}, which is not a URL on ${SITE_ORIGIN}`);
  } else if (checkLocal(ISSUER_METADATA, jwksPath) !== undefined) {
    const jwksName = jwksPath.replace(/^\//, '');
    const jwks = parseJson(jwksName);
    if (jwks !== undefined && !(Array.isArray(jwks?.keys) && jwks.keys.length === 0)) {
      bad(`${jwksName} must be exactly an empty key set ({"keys": []}). This origin signs nothing, so a key published here verifies nothing`);
    }
  }
}

// Both documents must link to the page that explains them.
for (const [name, document, member] of [
  [RESOURCE_METADATA, resourceMetadata, 'resource_documentation'],
  [ISSUER_METADATA, issuerMetadata, 'service_documentation'],
] as const) {
  const link = document?.[member];
  if (!document) continue;
  const reference = typeof link === 'string' ? sameOriginPath(link) : undefined;
  if (reference === undefined) {
    bad(`${name} ${member} is ${JSON.stringify(link)}. It should link the document that says why every list here is empty (/auth.md)`);
  } else {
    checkLocal(name, reference);
  }
}

// Neither path has an extension, so Cloudflare sends no type. Both RFCs require
// application/json.
for (const name of [RESOURCE_METADATA, ISSUER_METADATA]) {
  const rule = headerRuleValues(`/${name}`);
  if (!rule?.some((line) => /^Content-Type:\s*application\/json\b/i.test(line))) {
    bad(`_headers does not set Content-Type: application/json on /${name}. The path has no extension, so without the rule it is served with no type at all`);
  }
}


// --- /auth.md: agents fetch it and look for an H1 that contains "auth.md". Only `#`
// headings count, because scanners may miss an underlined one.
const authMdPath = path.join(root, 'auth.md');
if (!fs.existsSync(authMdPath)) {
  bad('auth.md is missing. /auth.md is the discovery document agents fetch for this origin');
} else {
  // Without code blocks, where `# auth.md` would be a shell comment.
  const authMd = fs.readFileSync(authMdPath, 'utf8').replace(/^```[\s\S]*?^```/gm, '');
  const h1s = [...authMd.matchAll(/^#[ \t]+(.*)$/gm)].map(([, text]) => text.trim());
  if (!h1s.some((text) => text.toLowerCase().includes('auth.md'))) {
    bad(h1s.length === 0
      ? 'auth.md has no H1 heading containing "auth.md" (found no ATX H1 at all). Agents locate the document by that heading'
      : `auth.md has no H1 heading containing "auth.md". Found [${h1s.join(', ')}]`);
  }

  // An agent needs to know whether /mcp wants credentials, and the card does not say.
  if (!/\/mcp\b/.test(authMd)) {
    bad('auth.md never mentions /mcp, but an MCP server card is published. An agent that reads the auth policy learns nothing about whether the server it just discovered needs a credential');
  }
}

// index.md and llms.txt both quote this under their H1.
const descriptionMatch = indexHtml.match(/<meta\s+name="description"\s+content="([^"]*)"/i);

// --- Descriptions: a search result shows about 160 characters. og:description and
// twitter:description repeat the sentence for link previews. The bio on the page and the
// JSON-LD description are longer on purpose and are not compared.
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
    bad(`${file} has ${descriptions.length} meta description elements. It needs exactly one, or a search engine writes the snippet itself`);
    continue;
  }
  const [description] = descriptions;
  // Counted as a reader would: an emoji is one character, and so is an escape such as &amp;.
  const length = [...description.replace(/&(?:#\w+|\w+);/g, '-')].length;
  if (length > DESCRIPTION_LIMIT) {
    const copies = ['og:description', 'twitter:description', ...(file === 'index.html' ? ['index.md', 'llms.txt'] : [])];
    bad(`${file} meta description is ${length} characters. A search result shows about ${DESCRIPTION_LIMIT} and cuts the rest, so the limit is ${DESCRIPTION_LIMIT}. Shorten it (and the copies that quote it: ${copies.join(', ')})`);
  }
  for (const [attribute, name] of [['property', 'og:description'], ['name', 'twitter:description']]) {
    const values = contentsOf(attribute, name);
    if (values.length !== 1) {
      bad(`${file} has ${values.length} ${name} meta elements. It needs exactly one, repeating the meta description, or a shared link previews with no description or the wrong one`);
    } else if (values[0] !== description) {
      bad(`${file} ${name} is not the meta description verbatim. The same sentence is written in three tags and one copy has drifted\n      ${name}: ${values[0]}\n      description: ${description}`);
    }
  }
}

/**
 * The lines of the blockquote under a markdown document's H1, without the `> `.
 * Join them with a space, which is how markdown renders a line break there.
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

// --- /index.md, the markdown copy of the homepage. src/worker.mts serves it at / when
// the request accepts text/markdown. It is written by hand, so its title, summary and
// talks are compared with the files they repeat.
const MARKDOWN_TWIN = 'index.md';
/** One talk as its entry in index.md. Each paragraph of the abstract is one line. */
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
  bad(`${MARKDOWN_TWIN} is missing. / would fall back to HTML for every agent that asks for markdown`);
} else {
  const twin = fs.readFileSync(twinPath, 'utf8');
  // The title must come first, so front matter fails too.
  if (!/^#[ \t]+\S/.test(twin)) {
    bad(`${MARKDOWN_TWIN} does not start with an ATX H1 ("# Jared Burrows"). The markdown homepage has no title`);
  }

  // The summary must equal the meta description, character for character. Keep both free
  // of HTML entities, which are not decoded here.
  if (!descriptionMatch) {
    bad('index.html: <meta name="description"> not found, so the markdown twin has nothing to match its summary blockquote against');
  } else if (/^#[ \t]+\S/.test(twin)) {
    const summary = summaryBlockquote(twin);
    if (summary.length === 0) {
      bad(`${MARKDOWN_TWIN} has no summary blockquote under its H1. The first thing after the title must be index.html's meta description, quoted`);
    } else if (summary.join(' ') !== descriptionMatch[1]) {
      bad(`${MARKDOWN_TWIN} summary blockquote is not index.html's meta description verbatim. The same sentence is written twice and one copy has drifted\n      ${MARKDOWN_TWIN}:   ${summary.join(' ')}\n      index.html: ${descriptionMatch[1]}`);
    }
  }

  // Titles are counted because two talks share one, so a set would miss a lost copy. Only
  // ### headings under "## Talks" count.
  const twinLines = twin.split('\n');
  const talksHeading = twinLines.findIndex((line) => /^##[ \t]+Talks[ \t]*$/.test(line));
  if (talksHeading === -1) {
    bad(`${MARKDOWN_TWIN} has no "## Talks" section. The markdown homepage publishes no talks at all`);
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
        bad(`${MARKDOWN_TWIN} does not list the talk "${title}" from static/js/talks.js. The HTML and markdown homepages would disagree about the talks`);
      } else if (inJs === 0) {
        bad(`${MARKDOWN_TWIN} lists a talk "${title}" that static/js/talks.js does not publish. The markdown homepage would keep serving a talk the site has dropped`);
      } else if (inJs !== inTwin) {
        bad(`${MARKDOWN_TWIN} lists the talk "${title}" ${inTwin} time(s) but static/js/talks.js publishes it ${inJs} time(s). The HTML and markdown homepages would disagree about the talks`);
      }
    }
    // The entries must match in full too, and not only by title.
    if (Array.isArray(talksFromJs)) {
      const rendered = newestFirst(talksFromJs).map(renderTwinTalk).join('\n\n');
      if (!twin.includes(`\n${rendered}\n`)) {
        bad(`${MARKDOWN_TWIN}: the talks are not what static/js/talks.js renders to. An agent reading markdown would be told something else about them than a reader of the page. Replace the ### entries under "## Talks" with exactly this:\n${rendered}`);
      }
    }
  }
}

// An agent that parses HTML finds index.md through rel=alternate, even without the
// Worker.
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

// index.md needs a canonical, or it competes with / in search. Markdown has no <link>, so
// it goes in the response header. The Worker copies these headers to / as well, where the
// canonical is still right.
const TWIN_CANONICAL = `Link: <${SITE_ORIGIN}/>; rel="canonical"`;
if (!headerRuleValues(`/${MARKDOWN_TWIN}`)?.includes(TWIN_CANONICAL)) {
  bad(`_headers "/${MARKDOWN_TWIN}" rule does not set "${TWIN_CANONICAL}". The markdown copy of the homepage would compete with it in search`);
}

// / has two versions, so caches must vary on Accept. src/worker.mts sets Vary on the
// responses it builds, but a 304 gets it only from here. Cloudflare's own cache ignores
// Vary, so the check on / further down covers that.
const homepageRule = headerRuleValues('/');
if (!homepageRule) {
  bad('_headers has no "/" rule, so the homepage cannot carry Vary: Accept');
} else {
  const varyValues = homepageRule
    .filter((line) => /^Vary:/i.test(line))
    .flatMap((line) => line.slice(line.indexOf(':') + 1).split(',').map((value) => value.trim().toLowerCase()));
  if (!varyValues.includes('accept')) {
    bad('_headers "/" rule does not set Vary: Accept. / is content-negotiated between HTML and markdown, so caches must key on Accept');
  }
}

// --- HTML pages state their charset. Without the rule Cloudflare sends a bare text/html.
const HTML_CONTENT_TYPE = 'Content-Type: text/html; charset=utf-8';
for (const htmlPath of ['/', '/api/', '/blog/', '/blog/2*']) {
  const rule = headerRuleValues(htmlPath);
  if (!rule?.includes(HTML_CONTENT_TYPE)) {
    bad(`_headers "${htmlPath}" rule does not set "${HTML_CONTENT_TYPE}". Without it the page is served as text/html with no charset`);
  }
}

// --- /llms.txt, the link index described by llmstxt.org. The format requires only the H1.
// Every link to this origin must name a real file.
const LLMS_TXT = 'llms.txt';
const llmsPath = path.join(root, LLMS_TXT);
if (!fs.existsSync(llmsPath)) {
  bad(`${LLMS_TXT} is missing. /llms.txt is the index an agent fetches to find every other document on this origin`);
} else {
  // Without code blocks, where a link is only an example.
  const llms = fs.readFileSync(llmsPath, 'utf8').replace(/^```[\s\S]*?^```/gm, '');
  if (!/^#[ \t]+\S/.test(llms)) {
    bad(`${LLMS_TXT} does not start with an ATX H1 ("# Jared Burrows"). The H1 is the one element llms.txt requires, and an agent has no name for this site without it`);
  } else if (descriptionMatch) {
    const summary = summaryBlockquote(llms);
    if (summary.length === 0) {
      bad(`${LLMS_TXT} has no summary blockquote under its H1. The first thing after the title must be index.html's meta description, quoted`);
    } else if (summary.join(' ') !== descriptionMatch[1]) {
      bad(`${LLMS_TXT} summary blockquote is not index.html's meta description verbatim. The same sentence is written twice and one copy has drifted\n      ${LLMS_TXT}:   ${summary.join(' ')}\n      index.html: ${descriptionMatch[1]}`);
    }
  }

  for (const [, target] of llms.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const reference = sameOriginPath(target) ?? (/^\/(?!\/)/.test(target) ? target : undefined);
    if (reference !== undefined) checkLocal(LLMS_TXT, reference);
  }

  // The index must lead to the API page and to the owner. The address comes from the homepage.
  const mailto = startTags(indexHtml).map((tag) => attributeOf(tag, 'href')).find((href) => href?.startsWith('mailto:'));
  for (const target of [`${SITE_ORIGIN}/api/`, mailto, `${SITE_ORIGIN}/.well-known/security.txt`]) {
    if (target !== undefined && !llms.includes(`](${target})`)) {
      bad(`${LLMS_TXT} does not link ${target}. An agent that starts from the index would never find it`);
    }
  }
}

// --- index.md and llms.txt link to the MCP server and the A2A agent, which the homepage
// does not mention.
for (const [file, prefix] of [['index.md', ''], [LLMS_TXT, SITE_ORIGIN]]) {
  for (const target of ['/mcp/server-card', '/.well-known/agent-card.json']) {
    if (fs.existsSync(path.join(root, file)) && !read(file).includes(`](${prefix}${target})`)) {
      bad(`${file} does not link ${prefix}${target}. An agent that reads it would never learn it can ask for the talks over MCP or A2A`);
    }
  }
}

// --- Links that open a new tab say so to screen readers, through one hidden sentence they
// all point at.
for (const [file, html] of HTML_PAGES) {
  const tags = startTags(html);
  const newTab = tags.filter((tag) => /^<a\b/i.test(tag) && attributeOf(tag, 'target') === '_blank');
  if (newTab.length > 0 && !tags.some((tag) => attributeOf(tag, 'id') === 'new-tab')) {
    bad(`${file} has links that open a new tab and no element with id="new-tab" to say so`);
  }
  for (const tag of newTab) {
    if (attributeOf(tag, 'aria-describedby') !== 'new-tab') {
      bad(`${file} link to ${attributeOf(tag, 'href')} opens a new tab without aria-describedby="new-tab". A screen reader user is moved with no warning`);
    }
  }
}

// --- The open-source list. The rows on the homepage are the ones to edit, and index.md and
// llms.txt repeat them. A failure prints the lines to paste.
const projectsStart = indexHtml.indexOf('<div class="projects">');
const projectsHtml = projectsStart === -1 ? '' : indexHtml.slice(projectsStart, indexHtml.indexOf('</nav>', projectsStart));
/** The reverse of escapeAttribute, for markdown and plain text. */
const unescapeText = (text: string) => text
  .replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const projectRows = [...projectsHtml
  .matchAll(/<a href="([^"]+)"[^>]*>\s*<span class="t">([^<]+)<\/span>\s*<span class="d">([^<]+)<\/span>/g)]
  .map(([, url, name, line]) => ({ url: unescapeText(url), name: unescapeText(name), line: unescapeText(line) }));
const projectLinks = startTags(projectsHtml).filter((tag) => /^<a\b/i.test(tag)).length;
if (projectRows.length === 0) {
  bad('index.html has no <div class="projects"> with rows in it. The open-source section is missing, and index.md and llms.txt have nothing to be compared to');
} else if (projectRows.length !== projectLinks) {
  bad(`index.html: ${projectLinks} links in <div class="projects">, but only ${projectRows.length} can be read as a project row. Each is <a href="…"> holding <span class="t">, then <span class="d">, with plain text in both, or index.md and llms.txt cannot be compared to it`);
} else {
  for (const [name, separator] of [[MARKDOWN_TWIN, ' — '], [LLMS_TXT, ': ']]) {
    if (!fs.existsSync(path.join(root, name))) continue;
    const list = projectRows.map((row) => `- [${row.name}](${row.url})${separator}${row.line}`).join('\n');
    if (!read(name).includes(`\n## Open source\n\n${list}\n\n`)) {
      bad(`${name}: the "## Open source" section is not what index.html lists. An agent would be told about different projects from the ones on the page. It should be exactly this:\n## Open source\n\n${list}`);
    }
  }
}

// --- The experience list. The rows on the homepage are the ones to edit, and index.md
// repeats them.
const jobsPage = withoutComments(indexHtml);
const jobsStart = jobsPage.indexOf('<div class="jobs">');
const jobsHtml = jobsStart === -1 ? '' : jobsPage.slice(jobsStart, jobsPage.indexOf('</ul>', jobsStart));
const jobRows = [...jobsHtml
  .matchAll(/<li>\s*<span class="t">([^<]+)<\/span>\s*<span class="role">([^<]+)<\/span>\s*<span class="yrs">([^<]+)<\/span>\s*<span class="d">([^<]+)<\/span>\s*<\/li>/g)]
  .map(([, ...cells]) => cells.map(unescapeText));
const jobItems = startTags(jobsHtml).filter((tag) => /^<li\b/i.test(tag)).length;
if (jobRows.length === 0) {
  bad('index.html has no <div class="jobs"> with rows in it. The experience section is missing, and index.md has nothing to be compared to');
} else if (jobRows.length !== jobItems) {
  bad(`index.html: ${jobItems} items in <div class="jobs">, but only ${jobRows.length} can be read as a job. Each is <li> holding <span class="t">, <span class="role">, <span class="yrs"> and <span class="d">, in that order, with plain text in each, or index.md cannot be compared to it`);
} else if (!jobsHtml.includes('<ul role="list">')) {
  bad('index.html: the list in <div class="jobs"> is not <ul role="list">. Its grid rows have no marker, so without the role Safari does not tell VoiceOver it is a list');
} else if (fs.existsSync(twinPath)) {
  const list = jobRows.map(([company, role, years, work]) => `- ${company} — ${role}, ${years}. ${work}`).join('\n');
  if (!read(MARKDOWN_TWIN).includes(`\n## Experience\n\n${list}\n\n`)) {
    bad(`${MARKDOWN_TWIN}: the "## Experience" section is not what index.html lists. An agent would be told about different jobs from the ones on the page. It should be exactly this:\n## Experience\n\n${list}`);
  }
}

// --- The same two lists in the JSON-LD.
const [undecoded] = /&(?!(?:amp|lt|gt|quot);)#?\w+;/.exec(projectsHtml + jobsHtml) ?? [];
if (undecoded !== undefined) {
  bad(`index.html: a job or project row has ${undecoded}, which this check would copy into the JSON-LD as written. Use the character itself`);
}
// Each employer's own site. The page does not link to them, so a new employer needs a line
// here.
const COMPANY_SITES: Record<string, string> = {
  Adobe: 'https://www.adobe.com/',
  Google: 'https://www.google.com/',
  Microsoft: 'https://www.microsoft.com/',
  Yahoo: 'https://www.yahoo.com/',
  'Northrop Grumman': 'https://www.northropgrumman.com/',
};
if (jobRows.length > 0 && jobRows.length === jobItems) {
  // Keyed by name, so two jobs at one company are one employer. The newest row comes first
  // and decides whether the job is current.
  const employers = new Map<string, { current: boolean, organization: object }>();
  const hasOccupation: object[] = [];
  let complete = true;
  for (const [company, role, years, work] of jobRows) {
    const [, startDate, endDate = startDate] = /^(\d{4})(?:–(\d{4}|present))?$/.exec(years) ?? [];
    if (startDate === undefined) {
      bad(`index.html: the years of the ${company} job are ${JSON.stringify(years)}. Write 2024, 2018–2023 or 2025–present, with an en dash, or the JSON-LD has no dates to give`);
      complete = false;
    }
    const current = endDate === 'present';
    // The dates go here and not on alumniOf, where schema.org reads startDate as the day
    // someone left.
    hasOccupation.push({
      '@type': 'Role', startDate, ...(current ? {} : { endDate }), hasOccupation: { '@type': 'Occupation', name: role, description: work },
    });
    // A consultant's row names a client, not an employer.
    if (/\bConsultant$/.test(role) || employers.has(company)) continue;
    if (!COMPANY_SITES[company]) {
      bad(`.github/validate-site.ts: COMPANY_SITES has no address for ${JSON.stringify(company)}. Add the company's own site there, then run this again for the JSON-LD to paste`);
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
    bad(`index.html: the jobs in the JSON-LD Person are not the ones in <div class="jobs">. A search engine would be told about different jobs from the ones on the page. Replace worksFor, alumniOf and hasOccupation, above sameAs, with exactly this:\n${block},`);
  }
}
if (projectRows.length > 0 && projectRows.length === projectLinks) {
  const projects = projectRows.map(({ url, name, line }) => ({
    '@type': 'SoftwareSourceCode', name, description: line, codeRepository: url, url, author: { '@id': PERSON_ID },
  }));
  if (!isDeepStrictEqual(homepageEntities.filter((node) => node?.['@type'] === 'SoftwareSourceCode'), projects)) {
    bad(`index.html: the projects in the JSON-LD @graph are not the ones in <div class="projects">. A search engine would be told about different projects from the ones on the page. Replace the SoftwareSourceCode nodes with exactly this:\n${graphBlock(projects)}`);
  }
}

// --- The JSON-LD also repeats the date the page last changed and the blog's name.
const homeLastmod = withoutComments(sitemapXml).match(/<loc>https:\/\/jaredsburrows\.com\/<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/)?.[1];
if (homeLastmod === undefined) {
  bad('sitemap.xml has no lastmod right after the loc of /. The ProfilePage in the JSON-LD has no dateModified to match');
} else if (!homepageEntities.some((node) => node?.['@type'] === 'ProfilePage' && node.dateModified === homeLastmod)) {
  bad(`index.html JSON-LD has no ProfilePage whose dateModified is ${JSON.stringify(homeLastmod)}, the lastmod of / in sitemap.xml. Change the two together`);
}
const blogName = withoutComments(indexHtml).match(/<a href="\/blog\/">\s*<span class="t">([^<]+)<\/span>/)?.[1];
const blog = blogName === undefined ? undefined
  : { '@type': 'Blog', '@id': `${SITE_ORIGIN}/blog/#blog`, name: unescapeText(blogName), url: `${SITE_ORIGIN}/blog/` };
if (!homepageEntities.some((node) => node?.['@id'] === WEBSITE_ID && isDeepStrictEqual(node.hasPart, blog))) {
  bad(blog
    ? `index.html JSON-LD has no WebSite whose hasPart is ${pageJson(blog)}, the blog the page links to`
    : 'index.html JSON-LD has a WebSite with a hasPart, but the page has no row that links to /blog/');
}

// --- One spelling per profile. A crawler that compares sameAs with the links sees two
// profiles when one has `www.` or a trailing slash. The page's rel=me links are the reference.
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
      bad(`${where} spells a profile ${url}, but index.html links it as ${expected}. One profile, one URL`);
    }
  }
}

// --- _headers: when two rules that match one path set the same header, the values are joined
// with a comma. Each glob is tested against the other with its * removed, which is only an
// approximation.
/** One `_headers` block. */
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
      // The branch above guarantees a rule.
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
    // Header names are case-insensitive (RFC 9110, section 5.1).
    const later = rules[j].names.map((other) => other.toLowerCase());
    for (const name of rules[i].names) {
      if (later.includes(name.toLowerCase())) {
        bad(`_headers: ${name} is set by overlapping rules ${rules[i].pattern} and ${rules[j].pattern}. The values would comma-join`);
      }
    }
  }
}

// --- _headers: Cross-Origin-Opener-Policy on every page stops a cross-origin page that opens
// this one, or is opened by it, from navigating it or reading its window.
// Don't add the two related headers. Cross-Origin-Embedder-Policy: require-corp blocks the
// YouTube and Speaker Deck iframes and the S3 thumbnails, and Cross-Origin-Resource-Policy
// blocks other sites from showing the avatar and icon.
const siteWideRule = rules.find((rule) => rule.pattern === '/*');
const openerPolicy = siteWideRule?.set.filter(({ name }) => name.toLowerCase() === 'cross-origin-opener-policy') ?? [];
if (openerPolicy.length !== 1 || openerPolicy[0].value !== 'same-origin') {
  bad('_headers "/*" rule must set Cross-Origin-Opener-Policy: same-origin exactly once');
}
// Two values join into one that browsers reject, and they fall back to unsafe-none. The
// overlap check above could miss some patterns, so no other rule may set it.
for (const rule of rules.filter((candidate) => candidate.pattern !== '/*')) {
  for (const { name } of rule.set) {
    if (name.toLowerCase() === 'cross-origin-opener-policy') {
      bad(`_headers rule ${rule.pattern} sets ${name}. Only "/*" may set it, or the values join and browsers fall back to unsafe-none`);
    }
  }
}
for (const rule of rules) {
  for (const { name } of rule.set) {
    if (['cross-origin-embedder-policy', 'cross-origin-resource-policy'].includes(name.toLowerCase())) {
      bad(`_headers rule ${rule.pattern} sets ${name}. It would block the talk embeds, the S3 thumbnails or the published avatar and icon`);
    }
  }
}

// --- _headers: / must never have a TTL. It is HTML or markdown depending on Accept, and
// Cloudflare's cache ignores Vary. If / were stored, one agent's request could put the
// markdown in front of every browser. max-age=0 is fine, because each hit then revalidates
// through the Worker. src/worker.mts sets the same value on the markdown response. Neither
// covers a Cache Rule set in the Cloudflare dashboard.
const NEGOTIATED_PATH = '/';
// Cloudflare prefers its own two headers to Cache-Control and does not send them on, so curl
// would not show them.
const TTL_HEADERS = ['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control'];
// The stale-* directives also let a cache answer without asking the Worker.
const TTL_DIRECTIVES = ['max-age', 's-maxage', 'stale-while-revalidate', 'stale-if-error'];
for (const rule of rules.filter((candidate) => globRegex(candidate.pattern).test(NEGOTIATED_PATH))) {
  const poisons = (name: string, value: string) => bad(`_headers rule ${rule.pattern} sets ${name}: ${value} on ${NEGOTIATED_PATH}. ${NEGOTIATED_PATH} serves HTML or markdown depending on Accept, and Cloudflare's cache ignores Vary, so a stored copy is handed to every client whatever it asked for: one agent request would leave the markdown homepage in the edge cache for browsers and Googlebot. ${NEGOTIATED_PATH} must keep revalidating (max-age=0)`);
  for (const { name, value } of rule.set) {
    const header = name.toLowerCase();
    // `Expires: 0` means already expired, so it is not a TTL.
    if (header === 'expires' && value.trim() !== '0') poisons(name, value);
    if (!TTL_HEADERS.includes(header)) continue;
    for (const directive of value.split(',')) {
      // RFC 9111 allows quotes around the value. Anything but zero fails, because some caches read
      // 60.0 or +600 as a number though the grammar allows only digits.
      const ttl = directive.trim().match(/^([a-z-]+)\s*=\s*"?([^"]*)"?$/i);
      if (ttl && TTL_DIRECTIVES.includes(ttl[1].toLowerCase()) && Number(ttl[2]) !== 0) {
        poisons(name, value);
      }
    }
  }
}

// --- A2A Agent Card (A2A 1.0, section 8.2). It describes /a2a, a Worker route, and repeats
// constants from src/a2a.mts.
const AGENT_CARD = '.well-known/agent-card.json';
const A2A_SOURCE = 'src/a2a.mts';
if (!fs.existsSync(path.join(root, AGENT_CARD))) {
  bad(`${AGENT_CARD} is missing. /a2a has no card, so no agent can discover it`);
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
        bad(`${AGENT_CARD} has no ${member}. A2A requires it`);
      }
    }
    for (const member of ['defaultInputModes', 'defaultOutputModes']) {
      if (!Array.isArray(card[member]) || card[member].length === 0) {
        bad(`${AGENT_CARD} has no ${member}. A2A requires a non-empty list`);
      }
    }
    if (card.capabilities === null || typeof card.capabilities !== 'object' || Array.isArray(card.capabilities)) {
      bad(`${AGENT_CARD} has no capabilities object. A2A requires one`);
    } else {
      // /a2a implements none of these.
      for (const capability of ['streaming', 'pushNotifications', 'extendedAgentCard']) {
        if (card.capabilities[capability] === true) {
          bad(`${AGENT_CARD} claims capabilities.${capability}, which ${A2A_SOURCE} does not implement`);
        }
      }
    }

    const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
    if (interfaces.length === 0) {
      bad(`${AGENT_CARD} has no supportedInterfaces. A card with no service URL describes an agent no one can call`);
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
        bad(`${where} url names ${route}, but wrangler.jsonc run_worker_first does not route that path to the Worker. The asset router would answer it with the 404 page`);
      }
    }

    if (card.version !== a2aConstant('AGENT_VERSION')) {
      bad(`${AGENT_CARD} version ${JSON.stringify(card.version)} disagrees with AGENT_VERSION in ${A2A_SOURCE}`);
    }

    const skills = Array.isArray(card.skills) ? card.skills : [];
    for (const [index, skill] of skills.entries()) {
      for (const member of ['id', 'name', 'description']) {
        if (typeof skill?.[member] !== 'string' || skill[member].trim() === '') {
          bad(`${AGENT_CARD} skills[${index}] has no ${member}. A2A requires it`);
        }
      }
      if (!Array.isArray(skill?.tags) || skill.tags.length === 0) {
        bad(`${AGENT_CARD} skills[${index}] has no tags. A2A requires a non-empty list`);
      }
    }
    const cardSkillIds = skills.map((skill: { id?: unknown }) => skill?.id);
    if (!isDeepStrictEqual(cardSkillIds, skillIds)) {
      bad(`${AGENT_CARD} lists skills ${JSON.stringify(cardSkillIds)}, but ${A2A_SOURCE} SKILL_IDS is ${JSON.stringify(skillIds)}. The card and the router disagree about what this agent does`);
    }

    for (const member of ['documentationUrl', 'iconUrl']) {
      if (typeof card[member] === 'string' && sameOriginPath(card[member]) !== undefined) {
        checkLocal(AGENT_CARD, card[member]);
      }
    }
  }
}

// --- _redirects: every line is well formed. Cloudflare redirects before it looks for a file,
// so a source needs none.
for (const line of redirects.split('\n')) {
  if (/^\s*(#|$)/.test(line)) continue;
  const [source, target, status, extra] = line.trim().split(/\s+/);
  if (!source?.startsWith('/') || !target || extra !== undefined
      || (status !== undefined && !['301', '302', '307', '308'].includes(status))) {
    bad(`_redirects: malformed line "${line.trim()}"`);
  }
}

// --- _redirects: every other spelling of a canonical URL gets a 301. Without a rule the asset
// router redirects with a 307 (html_handling: auto-trailing-slash), which tells a crawler to
// keep the old URL.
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
      bad(`_redirects has no rule for ${source}. The asset router would redirect it to ${pathname} with a 307, which tells a crawler the move is temporary; add "${source} ${pathname} 301"`);
    } else if (rule[1] !== pathname || rule[2] !== '301') {
      bad(`_redirects sends ${source} to ${rule[1]} with ${rule[2] ?? 'no status (a 302)'}. It is another spelling of ${SITE_ORIGIN}${pathname} and must redirect there with a 301`);
    }
  }
}

const POST_REDIRECT = '/blog/*.html /blog/:splat 301';
if (blogPages.length > 0 && !redirectRules.some((rule) => rule.join(' ') === POST_REDIRECT)) {
  bad(`_redirects does not have "${POST_REDIRECT}". The asset router would redirect a post's .html to its URL with a 307`);
}

// 404.html is not in ROUTED_PAGES, and has two other spellings.
for (const source of ['/404.html', '/404/']) {
  const rule = redirectRules.find(([from]) => from === source);
  if (!rule || rule[1] !== '/404' || rule[2] !== '301') {
    bad(`_redirects must send ${source} to /404 with a 301. The asset router redirects it with a 307, which tells a crawler to keep asking for it`);
  }
}

// --- /api/* says which methods it allows and lets any origin read it. The asset router's 405
// carries only the headers set in _headers.
if (!headerRuleValues('/api/*')?.includes('Allow: GET, HEAD')) {
  bad('_headers "/api/*" rule does not set "Allow: GET, HEAD". A 405 there would not say which methods work (RFC 9110, section 15.5.6)');
}
for (const name of fs.readdirSync(path.join(root, 'api')).filter((entry) => entry.endsWith('.json'))) {
  if (!headerRuleValues(`/api/${name}`)?.includes('Access-Control-Allow-Origin: *')) {
    bad(`_headers "/api/${name}" rule does not set "Access-Control-Allow-Origin: *". A page on another origin could not read the public API`);
  }
}

// --- /404 returns a 404. The asset router would serve 404.html there with a 200, so the path
// must be routed to the Worker, which sets the status.
const notFoundRoute = (() => {
  try {
    return /^const NOT_FOUND_PATH = '([^']+)';$/m.exec(read('src/worker.mts'))?.[1];
  } catch {
    return undefined;
  }
})();
if (notFoundRoute === undefined) {
  bad('src/worker.mts does not declare NOT_FOUND_PATH. Nothing puts a 404 on the not-found page when it is asked for by name, and this check has no path to look for in wrangler.jsonc');
} else if (!workerRoutes.includes(notFoundRoute)) {
  bad(`wrangler.jsonc run_worker_first does not route ${notFoundRoute} to the Worker. The asset router would serve the not-found page there with a 200`);
}

// --- Pages that need a nonce. Cloudflare injects a script that differs on every page view, so
// no hash can match. It copies a nonce from the CSP header, which the Worker adds.
for (const [file, , pathname] of ROUTED_PAGES) {
  if (!workerRoutes.includes(pathname)) {
    bad(`wrangler.jsonc run_worker_first does not route ${pathname} to the Worker. ${file} would be served without a CSP nonce, and the script Cloudflare injects into it blocked`);
  }
}

// --- security.txt expires (RFC 9116). Warn 60 days ahead and fail 14 days ahead. A date more
// than a year away fails too: the RFC advises against it, and it may be a typo.
const SECURITY_TXT = '.well-known/security.txt';
const DAY_MS = 86_400_000;
if (!fs.existsSync(path.join(root, SECURITY_TXT))) {
  bad(`${SECURITY_TXT} is missing. It is where a security report is told to go`);
} else {
  const expires = [...read(SECURITY_TXT).matchAll(/^Expires:(.*)$/gim)].map(([, value]) => value.trim());
  const [value = ''] = expires;
  const day = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.exec(value)?.[1];
  const expiry = Date.parse(value);
  // Date.parse reads February 30 as March 2, so compare the day it returns.
  const isDate = day !== undefined && !Number.isNaN(expiry) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
  const left = expiry - now;
  const daysLeft = Math.floor(left / DAY_MS);
  const renew = 'set Expires to a date less than a year ahead';
  if (expires.length !== 1) {
    bad(`${SECURITY_TXT} needs exactly one Expires line and has ${expires.length} (RFC 9116, section 2.5.5)`);
  } else if (!isDate) {
    bad(`${SECURITY_TXT} Expires is ${JSON.stringify(value)}, which is not an RFC 3339 date and time, such as 2027-05-18T05:00:00Z`);
  } else if (left <= 0) {
    bad(`${SECURITY_TXT} expired on ${value}: ${renew}`);
  } else if (left <= 14 * DAY_MS) {
    bad(`${SECURITY_TXT} expires in ${daysLeft} days, on ${value}: ${renew}`);
  } else if (left > 366 * DAY_MS) {
    bad(`${SECURITY_TXT} Expires is ${value}, more than 366 days away: ${renew}`);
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
