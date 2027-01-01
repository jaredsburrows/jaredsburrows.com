#!/usr/bin/env node
// Tests for .github/validate-site.ts. Each one copies the site to a temporary
// directory, makes one change there, and checks the exit code and the message.
// Usage: node .github/validate-site.test.ts
'use strict';

// Built-ins come from require because these files are CommonJS. TypeScript types a
// bare require() in a .ts file as `any`, so each one is annotated.
const fs: typeof import('fs') = require('fs');
const os: typeof import('os') = require('os');
const path: typeof import('path') = require('path');
const assert: typeof import('assert') = require('assert');
const { execFileSync }: typeof import('child_process') = require('child_process');

const repoRoot = path.join(__dirname, '..');
const validator = path.join(__dirname, 'validate-site.ts');
// Not part of the site, so not copied. `.claude` can hold whole copies of this repo,
// which would make every test slow.
const skipTopLevel = new Set(['.claude', '.git', '.github', '.idea', '.wrangler', 'node_modules']);
const originalHomeJs = fs.readFileSync(path.join(repoRoot, 'static/js/home.js'), 'utf8');

const originalHeaders = fs.readFileSync(path.join(repoRoot, '_headers'), 'utf8');
const originalIndexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');

// The validator requires index.md to quote the meta description exactly, so a test that
// rewrites one must rewrite the other.
const originalIndexMd = fs.readFileSync(path.join(repoRoot, 'index.md'), 'utf8');
const META_DESCRIPTION = (originalIndexHtml.match(/<meta name="description" content="([^"]*)">/) ?? [])[1];
assert.ok(META_DESCRIPTION, 'fixture assumption broken: index.html has no <meta name="description">');
// The block after the H1, however many lines it wraps to.
const blockAfterH1 = (markdown: string): string[] => {
  const lines = markdown.split('\n').slice(1);
  const start = lines.findIndex((line) => line.trim() !== '');
  const end = lines.findIndex((line, index) => index > start && line.trim() === '');
  return lines.slice(start, end === -1 ? undefined : end);
};
const SUMMARY_BLOCKQUOTE = blockAfterH1(originalIndexMd);
assert.strictEqual(
  SUMMARY_BLOCKQUOTE.map((line) => line.trim().replace(/^>[ \t]?/, '')).join(' '), META_DESCRIPTION,
  'fixture assumption broken: index.md no longer quotes the meta description as its summary blockquote');
assert.ok(SUMMARY_BLOCKQUOTE.every((line) => line.startsWith('> ')),
  'fixture assumption broken: index.md summary is no longer a blockquote');

// llms.txt quotes the same sentence, wrapped the same way.
const originalLlmsTxt = fs.readFileSync(path.join(repoRoot, 'llms.txt'), 'utf8');
assert.deepStrictEqual(blockAfterH1(originalLlmsTxt), SUMMARY_BLOCKQUOTE,
  'fixture assumption broken: llms.txt no longer quotes the meta description exactly as index.md wraps it');

// Rewrites the description everywhere at once, for tests about something else. The
// replacements are functions so that a `$` in the text stays as it is.
const withDescription = (text: string): Record<string, string> => ({
  'index.html': originalIndexHtml.replace(
    /((?:name="description"|property="og:description"|name="twitter:description") content=)"[^"]+"/g,
    (_, lead) => `${lead}"${text}"`),
  'index.md': originalIndexMd.replace(SUMMARY_BLOCKQUOTE.join('\n'), () => `> ${text}`),
  'llms.txt': originalLlmsTxt.replace(SUMMARY_BLOCKQUOTE.join('\n'), () => `> ${text}`),
});

// Sources the CSP must list. Each is dropped from _headers and index.html together, or the
// parity check would fail first.
const MEASUREMENT_SOURCES = [
  'https://analytics.google.com',
  'https://stats.g.doubleclick.net',
  'https://www.google.com',
];
// The same for the Cloudflare beacon, which no markup mentions.
const EDGE_INJECTED_SOURCES = [
  'https://static.cloudflareinsights.com',
  'https://cloudflareinsights.com',
];
for (const source of [...MEASUREMENT_SOURCES, ...EDGE_INJECTED_SOURCES]) {
  for (const [name, content] of [['_headers', originalHeaders], ['index.html', originalIndexHtml]]) {
    assert.ok(content.includes(` ${source} `),
      `fixture assumption broken: ${name} no longer lists ${source} in its CSP`);
  }
}

let passed = 0;
let failed = 0;

// Path to new content, null to delete the file, or a function that gets the copy's path.
type Overrides = Record<string, string | Buffer | null | ((file: string) => void)>;
// The validator's clock: 100 days before the real security.txt expires, so these tests keep
// passing as time goes by.
const realExpires = /^Expires: (.+)$/m.exec(fs.readFileSync(path.join(repoRoot, '.well-known/security.txt'), 'utf8'))?.[1] ?? '';
assert.ok(!Number.isNaN(Date.parse(realExpires)), 'fixture assumption broken: security.txt has no Expires date');
const NOW = new Date(Date.parse(realExpires) - 100 * 86_400_000).toISOString();
/** @param now The time the validator is told it is. */
const runValidator = (overrides: Overrides, now = NOW): { code: number, stdout: string, stderr: string } => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-site-test-'));
  try {
    for (const name of fs.readdirSync(repoRoot)) {
      if (skipTopLevel.has(name)) continue;
      fs.cpSync(path.join(repoRoot, name), path.join(tmp, name), { recursive: true });
    }
    for (const [name, content] of Object.entries(overrides)) {
      if (content === null) fs.rmSync(path.join(tmp, name), { force: true });
      else if (typeof content === 'function') content(path.join(tmp, name));
      else fs.writeFileSync(path.join(tmp, name), content);
    }
    try {
      const stdout = execFileSync('node', [validator, tmp, now], { encoding: 'utf8' });
      return { code: 0, stdout, stderr: '' };
    } catch (error) {
      // execFileSync throws an Error carrying the child's exit status and pipes.
      const failure = error as { status: number, stdout?: string, stderr?: string };
      return { code: failure.status, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};

/** Runs the validator with `mutate` applied to static/js/home.js. */
const test = (
  name: string,
  mutate: (src: string) => string,
  expectCode: number,
  expectStderrIncludes?: string,
) => {
  let result;
  try {
    result = runValidator({ 'static/js/home.js': mutate(originalHomeJs) });
    assert.strictEqual(result.code, expectCode,
      `expected exit ${expectCode}, got ${result.code}\nstderr:\n${result.stderr}`);
    if (expectStderrIncludes) {
      assert.ok(result.stderr.includes(expectStderrIncludes),
        `expected stderr to include ${JSON.stringify(expectStderrIncludes)}\nstderr:\n${result.stderr}`);
    }
    console.log(`ok - ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(`  ${(error as Error).message}`);
    failed += 1;
  }
};

test('unmodified home.js passes', (src) => src, 0);

// --- The allow list each embed() call passes.
test('Speaker Deck allow is fullscreen-only, YouTube unchanged', (src) => {
  const speakerdeckCall = /embed\(`https:\/\/speakerdeck\.com\/player\/[^`]+`,[^,]+,\s*\n?\s*'([^']+)'\)/;
  const youtubeCall = /embed\(`https:\/\/www\.youtube-nocookie\.com\/embed\/[^`]+`,[^,]+,\s*\n?\s*'([^']+)'\)/;
  const sd = src.match(speakerdeckCall);
  const yt = src.match(youtubeCall);
  assert.ok(sd, 'Speaker Deck embed() call not found');
  assert.ok(yt, 'YouTube embed() call not found');
  assert.strictEqual(sd[1], 'fullscreen', 'Speaker Deck allow list changed');
  assert.strictEqual(yt[1], 'fullscreen; encrypted-media; picture-in-picture', 'YouTube allow list changed');
  return src; // assertion-only: no mutation, must still validate clean
}, 0);

// Without the third argument, the attribute would be the string "undefined".
test('no embed() call site omits the allow argument', (src) => {
  const calls = [...src.matchAll(/embed\(([\s\S]*?)\)\)/g)].map((m) => m[1]);
  assert.ok(calls.length >= 2, `expected at least 2 embed() calls, found ${calls.length}`);
  for (const args of calls) {
    const parts = args.split(',');
    assert.ok(parts.length >= 3, `embed() call missing allow argument: embed(${args})`);
    assert.ok(!/\bundefined\b/.test(args), `embed() call passes undefined: embed(${args})`);
  }
  return src;
}, 0);

// --- Measurement CSP coverage: gtag.js sends hits to hosts the markup does not mention.
/**
 * @param expectStderrIncludes One message or several that must be there.
 * @param expectStderrOmits A message that must not be there.
 */
const testFiles = (
  name: string,
  overrides: Overrides,
  expectCode: number,
  expectStderrIncludes?: string | string[],
  expectStderrOmits?: string,
) => {
  let result;
  try {
    result = runValidator(overrides);
    assert.strictEqual(result.code, expectCode,
      `expected exit ${expectCode}, got ${result.code}\nstderr:\n${result.stderr}`);
    for (const expected of [expectStderrIncludes ?? []].flat()) {
      assert.ok(result.stderr.includes(expected),
        `expected stderr to include ${JSON.stringify(expected)}\nstderr:\n${result.stderr}`);
    }
    assert.ok(expectStderrOmits === undefined || !result.stderr.includes(expectStderrOmits),
      `expected stderr not to include ${JSON.stringify(expectStderrOmits)}\nstderr:\n${result.stderr}`);
    console.log(`ok - ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(`  ${(error as Error).message}`);
    failed += 1;
  }
};

// Drops sources from _headers and index.html together, so the two still match.
const dropSources = (sources: string[]): Record<string, string> => {
  const strip = (content: string) => sources.reduce((out, source) => out.split(` ${source} `).join(' '), content);
  return { '_headers': strip(originalHeaders), 'index.html': strip(originalIndexHtml) };
};

for (const source of MEASUREMENT_SOURCES) {
  testFiles(`dropping ${source} from connect-src fails closed`,
    dropSources([source]), 1, `connect-src does not allow ${source}`);
}

// A `*.` source needs at least one label in front, so it does not cover the apex.
testFiles('the *.analytics.google.com wildcard does not satisfy the apex requirement',
  dropSources(['https://analytics.google.com']), 1,
  'connect-src does not allow https://analytics.google.com');

// The cases below edit GTM's inline loader, so its hash always fails. They check that no
// measurement host is reported as well.
const EDITED_LOADER = 'matches no inline <script> on any page';

testFiles('removing the tag loads drops the measurement requirement', (() => {
  const neutralize = (content: string) =>
    content.replace(/googletagmanager\.com\/(?:gtag\/js|gtm\.js)/g, 'googletagmanager.com/ns.html');
  const dropped = dropSources(MEASUREMENT_SOURCES);
  return { ...dropped, 'index.html': neutralize(dropped['index.html']) };
})(), 1, EDITED_LOADER, 'connect-src does not allow');

// A URL that only contains the tag host must not count. The lookalike goes in GTM's inline
// script and not in a src, or the script-src check would report it.
for (const lookalike of [
  'https://notgoogletagmanager.com/gtm.js',
  'https://evil.example/?x=googletagmanager.com/gtm.js',
]) {
  testFiles(`${lookalike} does not satisfy the tag-load gate`, (() => {
    const dropped = dropSources(MEASUREMENT_SOURCES);
    const html = dropped['index.html']
      .replace('googletagmanager.com/gtag/js', 'googletagmanager.com/ns.html')
      .replace('https://www.googletagmanager.com/gtm.js', lookalike);
    assert.ok(html.includes(lookalike), `fixture assumption broken: ${lookalike} was not substituted in`);
    return { ...dropped, 'index.html': html };
  })(), 1, EDITED_LOADER, 'connect-src does not allow');
}

// --- Edge-injected CSP coverage: Cloudflare adds its beacon to the HTML it serves.
for (const [source, directive] of [
  ['https://static.cloudflareinsights.com', 'script-src'],
  ['https://cloudflareinsights.com', 'connect-src'],
]) {
  testFiles(`dropping ${source} from ${directive} fails closed`,
    dropSources([source]), 1, `${directive} does not allow ${source}`);
}

testFiles('static.cloudflareinsights.com does not satisfy the apex connect-src requirement',
  dropSources(['https://cloudflareinsights.com']), 1,
  'connect-src does not allow https://cloudflareinsights.com');

// The beacon comes from a Cloudflare zone setting, so it is required even without the tag.
testFiles('the beacon requirement survives removing the gtag/gtm loads', (() => {
  const neutralize = (content: string) =>
    content.replace(/googletagmanager\.com\/(?:gtag\/js|gtm\.js)/g, 'googletagmanager.com/ns.html');
  const dropped = dropSources(EDGE_INJECTED_SOURCES);
  return { ...dropped, 'index.html': neutralize(dropped['index.html']) };
})(), 1, 'script-src does not allow https://static.cloudflareinsights.com');

// --- Inline code runs by hash.
const HASH = /'sha256-[^']+'/;
const [SCRIPT_SRC, STYLE_SRC] = ['script-src', 'style-src'].map((name) =>
  originalHeaders.match(new RegExp(`(?<=;) ${name} [^;]+`))?.[0] ?? '');
assert.ok(HASH.test(SCRIPT_SRC) && HASH.test(STYLE_SRC), 'fixture assumption broken: _headers has no hashes in script-src or style-src');
// The meta tag repeats style-src exactly, so both copies change together.
const withPolicy = (from: string, to: string): Record<string, string> => ({
  '_headers': originalHeaders.replace(from, () => to),
  'index.html': originalIndexHtml.replace(from, () => to),
});

testFiles('an edited inline script fails the build and prints its new hash',
  { 'index.html': originalIndexHtml.replace("gtag('js', new Date());", "gtag('js',  new Date());") },
  1, ["CSP script-src is missing 'sha256-", 'An inline <script> in index.html is blocked', 'matches no inline <script> on any page']);
testFiles('an edited inline style on /api/ fails the build',
  { 'api/index.html': fs.readFileSync(path.join(repoRoot, 'api/index.html'), 'utf8').replace('<style>', '<style>\n') },
  1, ["CSP style-src is missing 'sha256-", 'An inline <style> in api/index.html is blocked']);
testFiles('a new inline script on the 404 page fails the build',
  { '404.html': fs.readFileSync(path.join(repoRoot, '404.html'), 'utf8').replace('</head>', '<script>void 0</script></head>') },
  1, 'An inline <script> in 404.html is blocked');
testFiles('an external script needs no hash',
  { '404.html': fs.readFileSync(path.join(repoRoot, '404.html'), 'utf8').replace('</head>', '<script src="/static/js/home.js"></script></head>') },
  0);
testFiles('a hash that matches nothing fails the build',
  withPolicy(STYLE_SRC, `${STYLE_SRC} 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='`),
  1, 'matches no inline <style> on any page');
testFiles("'unsafe-inline' back in style-src fails the build",
  withPolicy(STYLE_SRC, `${STYLE_SRC} 'unsafe-inline'`),
  1, "CSP style-src lists 'unsafe-inline'");
testFiles("'unsafe-inline' back in script-src fails the build",
  { '_headers': originalHeaders.replace(SCRIPT_SRC, () => `${SCRIPT_SRC} 'unsafe-inline'`) },
  1, "CSP script-src lists 'unsafe-inline'");
testFiles('a constant nonce in _headers fails the build',
  { '_headers': originalHeaders.replace(SCRIPT_SRC, () => `${SCRIPT_SRC} 'nonce-abc123'`) },
  1, "CSP script-src lists 'nonce-abc123'");
// Each of these lets inline code run while every hash is still in place.
for (const [what, directive] of [
  ['script-src-elem', " script-src-elem 'self' 'unsafe-inline'"],
  ['script-src-attr', " script-src-attr 'unsafe-inline'"],
  ['style-src-elem', " style-src-elem 'self' 'unsafe-inline'"],
  ['style-src-attr', " style-src-attr 'unsafe-inline'"],
  ['Script-Src-Elem', " Script-Src-Elem 'self' 'unsafe-inline'"],
] as const) {
  testFiles(`a ${what} directive fails the build`,
    withPolicy(" object-src 'none'", `${directive}; object-src 'none'`),
    1, `sets ${what.toLowerCase()}, which overrides`);
}
// A browser obeys the first of two and ignores the second.
testFiles('a looser script-src ahead of the real one fails the build',
  { '_headers': originalHeaders.replace(SCRIPT_SRC, () => ` script-src 'self' 'unsafe-inline';${SCRIPT_SRC}`) },
  1, '_headers CSP has script-src twice');
testFiles('a repeated directive in the meta tag fails the build',
  { 'index.html': originalIndexHtml.replace("; object-src 'none'", "; object-src 'none'; Object-Src 'self'") },
  1, 'index.html meta CSP has object-src twice');
for (const source of ['data:', 'https:', "'sha384-AAAA'", "'UNSAFE-INLINE'", "'unsafe-eval'", 'https://example.com']) {
  testFiles(`${source} in script-src fails the build`,
    withPolicy(' https://static.cloudflareinsights.com https://*.googletagmanager.com; style-src', ` https://static.cloudflareinsights.com https://*.googletagmanager.com ${source}; style-src`),
    1, `CSP script-src lists ${source}`);
}
testFiles('a host in style-src fails the build',
  withPolicy(STYLE_SRC, `${STYLE_SRC} https://example.com`),
  1, 'CSP style-src lists https://example.com');
for (const [what, from, to] of [
  ['with hashes', "script-src 'self' 'unsafe-inline'", `${SCRIPT_SRC.trim().split(' https://')[0]}`],
  ["without 'unsafe-inline'", "script-src 'self' 'unsafe-inline'", "script-src 'self'"],
  ['with an extra origin', "script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' https://example.com"],
] as const) {
  assert.ok(originalIndexHtml.includes(from), 'fixture assumption broken: the meta CSP no longer allows inline scripts');
  testFiles(`a meta script-src ${what} fails the build`,
    { 'index.html': originalIndexHtml.replace(from, () => to) },
    1, 'CSP drift: script-src differs');
}
for (const attribute of ['style="color:red"', 'onclick="void 0"', "STYLE='color:red'"]) {
  testFiles(`a ${attribute.split('=')[0]} attribute fails the build`,
    { 'index.html': originalIndexHtml.replace('<footer>', `<footer ${attribute}>`) },
    1, `index.html has a ${attribute.split('=')[0].toLowerCase()} attribute, which the CSP blocks`);
}

// --- RFC 9727 API catalog.
const originalCatalog = fs.readFileSync(path.join(repoRoot, '.well-known/api-catalog'), 'utf8');
const originalTalksJs = fs.readFileSync(path.join(repoRoot, 'static/js/talks.js'), 'utf8');
assert.ok(originalCatalog.includes('https://jaredsburrows.com/api/openapi.json'),
  'fixture assumption broken: the catalog no longer links api/openapi.json');
assert.ok(originalHeaders.includes('application/linkset+json'),
  'fixture assumption broken: _headers no longer sets the linkset content type');

testFiles('a talk added to talks.js but not api/talks.json fails closed', {
  'static/js/talks.js': originalTalksJs.replace(
    'window.TALKS = [',
    "window.TALKS = [\n  {\n    date: '2018-01-01',\n    title: 'Unpublished',\n    where: 'Nowhere',\n    youtube: 'aaaaaaaaaaa'\n  },"),
}, 1, 'api/talks.json is out of sync');

testFiles('api/talks.json edited away from talks.js fails closed', {
  'api/talks.json': JSON.stringify({ talks: [{ date: '1999-01-01', title: 'Drifted', where: 'Nowhere' }] }, null, 2),
}, 1, 'api/talks.json is out of sync');

// RFC 9727 Section 6.2 requires this type, and Cloudflare infers none for a file with no
// extension.
testFiles('dropping the linkset content type from _headers fails closed', {
  '_headers': originalHeaders.split('\n')
    .filter((line) => !line.includes('application/linkset+json')).join('\n'),
}, 1, 'application/linkset+json');

testFiles('a catalog that is not valid JSON fails closed', {
  '.well-known/api-catalog': '{ "linkset": [ ',
}, 1, 'is not valid JSON');

testFiles('a catalog href pointing at a missing file fails closed', {
  '.well-known/api-catalog': originalCatalog.replace('/api/openapi.json', '/api/openapi-v2.json'),
}, 1, 'references missing file');

testFiles('a linkset entry without an anchor fails closed', {
  '.well-known/api-catalog': JSON.stringify({ linkset: [{ 'service-doc': [{ href: 'https://jaredsburrows.com/api/' }] }] }, null, 2),
}, 1, 'entry 1 has no anchor');

testFiles('an openapi.json path with no file behind it fails closed', {
  'api/openapi.json': fs.readFileSync(path.join(repoRoot, 'api/openapi.json'), 'utf8')
    .replace('"/api/health.json"', '"/api/status.json"'),
}, 1, 'openapi.json describes /api/status.json');
// --- /auth.md: agents find it by an H1 that contains "auth.md".
const originalAuthMd = fs.readFileSync(path.join(repoRoot, 'auth.md'), 'utf8');
assert.ok(/^#\s+.*auth\.md/im.test(originalAuthMd),
  'fixture assumption broken: auth.md no longer has an H1 containing "auth.md"');

testFiles('a missing auth.md fails closed', { 'auth.md': null }, 1, 'auth.md is missing');

testFiles('auth.md retitled to a heading without "auth.md" fails closed',
  { 'auth.md': originalAuthMd.replace(/^#\s+.*$/m, '# Authentication') },
  1, 'H1 heading containing "auth.md"');

testFiles('auth.md with the name only in an H2 fails closed',
  { 'auth.md': originalAuthMd.replace(/^#\s+(.*)$/m, '## $1') },
  1, 'H1 heading containing "auth.md"');

testFiles('auth.md with a titled H1 containing the name passes',
  { 'auth.md': originalAuthMd.replace(/^#\s+.*$/m, "# Jared Burrows' auth.md") }, 0);

// --- JSON-LD. These edits don't depend on which fields the block has.
const JSONLD_BLOCK = /(<script[^>]*type="application\/ld\+json"[^>]*>)([\s\S]*?)(<\/script>)/i;
assert.ok(JSONLD_BLOCK.test(originalIndexHtml),
  'fixture assumption broken: index.html no longer has a JSON-LD block');

const mutateJsonLd = (transform: (body: string) => string): string =>
  originalIndexHtml.replace(JSONLD_BLOCK, (match, open, body, close) => `${open}${transform(body)}${close}`);

testFiles('a trailing comma in the JSON-LD block fails closed', {
  'index.html': mutateJsonLd((body) => {
    const close = body.lastIndexOf('}');
    return `${body.slice(0, close)},${body.slice(close)}`;
  }),
}, 1, 'index.html JSON-LD block 1 is not valid JSON');

testFiles('a JSON-LD @context that is not schema.org fails closed', {
  'index.html': mutateJsonLd((body) =>
    body.replace(/("@context"\s*:\s*)"[^"]*"/, '$1"https://example.org"')),
}, 1, 'It must resolve to the schema.org host');

// Each of these contains "schema.org" and is another host.
for (const lookalike of [
  'https://schema.org.org',
  'https://schema.org.example.com',
  'https://notschema.org',
]) {
  testFiles(`a JSON-LD @context of ${lookalike} fails closed`, {
    'index.html': mutateJsonLd((body) =>
      body.replace(/("@context"\s*:\s*)"[^"]*"/, `$1"${lookalike}"`)),
  }, 1, 'It must resolve to the schema.org host');
}

testFiles('a JSON-LD @context of http://schema.org passes', {
  'index.html': mutateJsonLd((body) =>
    body.replace(/("@context"\s*:\s*)"[^"]*"/, '$1"http://schema.org"')),
}, 0);

testFiles('a JSON-LD @context array containing schema.org passes', {
  'index.html': mutateJsonLd((body) =>
    body.replace(/("@context"\s*:\s*)"[^"]*"/, '$1["https://example.org/ctx", "https://schema.org"]')),
}, 0);

const SECOND_BLOCK = (json: string) => `<script type="application/ld+json">${json}</script>`;
const withSecondBlock = (json: string) =>
  originalIndexHtml.replace(JSONLD_BLOCK, (match) => `${match}\n    ${SECOND_BLOCK(json)}`);

testFiles('a second, valid JSON-LD block passes', {
  'index.html': withSecondBlock('{"@context": "https://schema.org", "@type": "WebSite", "name": "Jared Burrows", "url": "https://jaredsburrows.com/"}'),
}, 0);

testFiles('a malformed second JSON-LD block fails closed naming block 2', {
  'index.html': withSecondBlock('{"@context": "https://schema.org", "@type": "WebSite",}'),
}, 1, 'index.html JSON-LD block 2 is not valid JSON');

// --- Absolute URLs on this origin name local files too. The meta tags name the social card
// and the JSON-LD names the portrait.
const AVATAR = 'static/image/avatar-460.jpg';
const SOCIAL_CARD = 'static/image/social-card.jpg';
for (const image of [AVATAR, SOCIAL_CARD]) {
  assert.ok(originalIndexHtml.includes(`https://jaredsburrows.com/${image}`),
    `fixture assumption broken: index.html no longer references ${image} absolutely`);
  assert.ok(!originalIndexHtml.includes(`"${image}"`),
    `fixture assumption broken: ${image} is now referenced relatively too, so the absolute refs are no longer the only ones`);
}

testFiles(`renaming ${SOCIAL_CARD} without updating the meta tags fails closed`, {
  [SOCIAL_CARD]: null,
  'static/image/social-card-2.jpg': 'not really a JPEG, and existence is all that is checked',
}, 1, `index.html references missing file /${SOCIAL_CARD}`);

testFiles(`renaming ${AVATAR} without updating the JSON-LD fails closed`, {
  [AVATAR]: null,
  'static/image/avatar-461.jpg': 'not really a JPEG, and existence is all that is checked',
}, 1, `index.html JSON-LD block 1 references missing file /${AVATAR}`);

// The two tags must name one picture, so tests change them together.
const PREVIEW_IMAGE = /((?:property="og:image"|name="twitter:image") content=)"[^"]+"/g;
assert.strictEqual((originalIndexHtml.match(PREVIEW_IMAGE) ?? []).length, 2,
  'fixture assumption broken: index.html no longer has exactly one og:image and one twitter:image');

testFiles('an og:image pointing at a file that does not exist fails closed', {
  'index.html': originalIndexHtml.replace(PREVIEW_IMAGE, '$1"https://jaredsburrows.com/static/image/avatar-gone.jpg"'),
}, 1, 'index.html references missing file /static/image/avatar-gone.jpg');

testFiles('a JSON-LD image pointing at a file that does not exist fails closed', {
  'index.html': mutateJsonLd((body) =>
    body.replace(/("image"\s*:\s*"https:\/\/jaredsburrows\.com)\/[^"]+"/, '$1/static/image/avatar-gone.jpg"')),
}, 1, 'JSON-LD block 1 references missing file /static/image/avatar-gone.jpg');

// A URL on another host is not a local file. It still fails as a preview image, because it
// cannot be measured here.
const OFF_ORIGIN_IMAGE = 'which is not an absolute URL on https://jaredsburrows.com';
testFiles('an off-origin og:image is not treated as a local file', {
  'index.html': originalIndexHtml.replace(PREVIEW_IMAGE, '$1"https://example.com/avatar.jpg"'),
}, 1, OFF_ORIGIN_IMAGE, 'references missing file');
// --- ARD capability manifest, published at two paths and linked from robots.txt.
const AI_CATALOG = '.well-known/ai-catalog.json';
const ARD = '.well-known/ard.json';
const originalAiCatalog = fs.readFileSync(path.join(repoRoot, AI_CATALOG), 'utf8');
const originalRobots = fs.readFileSync(path.join(repoRoot, 'robots.txt'), 'utf8');
assert.strictEqual(originalAiCatalog, fs.readFileSync(path.join(repoRoot, ARD), 'utf8'),
  `fixture assumption broken: ${AI_CATALOG} and ${ARD} are no longer byte-identical`);
assert.ok(originalAiCatalog.includes('https://jaredsburrows.com/api/openapi.json'),
  `fixture assumption broken: ${AI_CATALOG} no longer advertises api/openapi.json`);
assert.ok(/^Agentmap:\s*\S+$/m.test(originalRobots),
  'fixture assumption broken: robots.txt no longer has an Agentmap directive');

testFiles('a one-character drift between the two manifest copies fails closed',
  { [ARD]: originalAiCatalog.replace('"Talks dataset"', '"Talks Dataset"') },
  1, 'are not byte-identical');

testFiles('a manifest that is not valid JSON fails closed',
  { [AI_CATALOG]: originalAiCatalog.replace('"entries": [', '"entries": [,') },
  1, `${AI_CATALOG} is not valid JSON`);

testFiles('one manifest copy missing entirely fails closed',
  { [ARD]: null },
  1, `${ARD} is missing. The ARD manifest is published at both well-known paths`);

// Both copies are changed, so that only the URL check fails.
testFiles('an entry url pointing at a missing file fails closed', (() => {
  const broken = originalAiCatalog.replace('/api/openapi.json', '/api/nope.json');
  assert.notStrictEqual(broken, originalAiCatalog, 'fixture assumption broken: no openapi.json url to break');
  return { [AI_CATALOG]: broken, [ARD]: broken };
})(), 1, 'references missing file /api/nope.json');

const ardEntryMutations: Array<[string, (entry: any) => any, string]> = [
  ['both url and data', (entry) => ({ ...entry, data: { talks: [] } }), 'has both'],
  ['neither url nor data', ({ url, ...entry }) => entry, 'has neither'],
];
for (const [name, mutate, expected] of ardEntryMutations) {
  testFiles(`an entry with ${name} fails closed`, (() => {
    const manifest = JSON.parse(originalAiCatalog);
    manifest.entries[0] = mutate(manifest.entries[0]);
    const text = JSON.stringify(manifest, null, 2);
    return { [AI_CATALOG]: text, [ARD]: text };
  })(), 1, `entry 1 must have exactly one of url or data (ARD Section 4.3) but ${expected}`);
}

testFiles('a robots.txt Agentmap pointing at a missing file fails closed',
  { 'robots.txt': originalRobots.replace(/^Agentmap:.*$/m, 'Agentmap: https://jaredsburrows.com/.well-known/nope.json') },
  1, 'robots.txt Agentmap references missing file /.well-known/nope.json');

// --- A URL with `..` must not match a file outside the site. The path is deep enough to reach
// the file system root from any temporary directory.
const ESCAPE_TARGET = '/etc/hosts';
const TRAVERSAL = `/${'../'.repeat(10)}${ESCAPE_TARGET.slice(1)}`;
const ENCODED_TRAVERSAL = `/${'%2e%2e%2f'.repeat(10)}${ESCAPE_TARGET.slice(1)}`;
assert.ok(fs.existsSync(ESCAPE_TARGET),
  `fixture assumption broken: ${ESCAPE_TARGET} does not exist, so the traversal cases cannot prove an escape`);
assert.strictEqual(path.join('/deep/scratch/dir', TRAVERSAL.replace(/^\//, '')), ESCAPE_TARGET,
  'fixture assumption broken: the traversal no longer reaches outside the tree the way the unfixed check resolved it');

const withManifestUrl = (url: string) => {
  const manifest = JSON.parse(originalAiCatalog);
  manifest.entries[0].url = url;
  const text = JSON.stringify(manifest, null, 2);
  return { [AI_CATALOG]: text, [ARD]: text };
};

testFiles('a manifest entry url with a ../ traversal out of the repo fails closed',
  withManifestUrl(`${'https://jaredsburrows.com'}${TRAVERSAL}`),
  1, `references missing file ${TRAVERSAL}`);

// The URL parser leaves `%2e%2e%2f` alone, so only the decoded path shows the `../`. The
// message proves that the containment check caught it.
testFiles('a manifest entry url with a percent-encoded traversal fails closed',
  withManifestUrl(`${'https://jaredsburrows.com'}${ENCODED_TRAVERSAL}`),
  1, 'escapes the site root');

// --- The manifest entry for the authentication policy. Both copies are changed, or the byte
// comparison would fail first.
const AUTH_ENTRY_ID = 'urn:air:jaredsburrows.com:policy:auth';
assert.ok(originalAiCatalog.includes(AUTH_ENTRY_ID),
  `fixture assumption broken: ${AI_CATALOG} no longer advertises ${AUTH_ENTRY_ID}`);

/** Both manifest copies, with `mutate` applied to the parsed object. */
const bothManifests = (mutate: (manifest: any) => void): Record<string, string> => {
  const manifest = JSON.parse(originalAiCatalog);
  mutate(manifest);
  const text = JSON.stringify(manifest, null, 2) + '\n';
  return { [AI_CATALOG]: text, [ARD]: text };
};

testFiles('a manifest with no authentication-policy entry fails closed',
  bothManifests((manifest) => {
    manifest.entries = manifest.entries.filter((entry: any) => entry.identifier !== AUTH_ENTRY_ID);
  }),
  1, `has no ${AUTH_ENTRY_ID} entry`);

testFiles('an authentication-policy entry pointing at another document fails closed',
  bothManifests((manifest) => {
    const entry = manifest.entries.find((candidate: any) => candidate.identifier === AUTH_ENTRY_ID);
    entry.url = 'https://jaredsburrows.com/index.md';
  }),
  1, 'rather than /auth.md');

// --- auth.md must say whether /mcp needs credentials.
testFiles('auth.md with its /mcp section removed fails closed while a card is published',
  { 'auth.md': originalAuthMd.replace(/\n## The MCP server[\s\S]*$/, '\n') },
  1, 'auth.md never mentions /mcp');

testFiles('a robots.txt Agentmap with a ../ traversal out of the repo fails closed',
  { 'robots.txt': originalRobots.replace(/^Agentmap:.*$/m, `Agentmap: https://jaredsburrows.com${TRAVERSAL}`) },
  1, `robots.txt Agentmap references missing file ${TRAVERSAL}`);

testFiles('an api-catalog href with a ../ traversal out of the repo fails closed',
  {
    '.well-known/api-catalog': fs.readFileSync(path.join(repoRoot, '.well-known/api-catalog'), 'utf8')
      .replace('https://jaredsburrows.com/api/openapi.json', `https://jaredsburrows.com${TRAVERSAL}`),
  },
  1, `.well-known/api-catalog entry 1 references missing file ${TRAVERSAL}`);

testFiles('a JSON-LD same-origin URL with a ../ traversal out of the repo fails closed', {
  'index.html': mutateJsonLd((body) =>
    body.replace(/("image"\s*:\s*"https:\/\/jaredsburrows\.com)\/[^"]+"/, `$1${TRAVERSAL}"`)),
}, 1, `index.html JSON-LD block 1 references missing file ${TRAVERSAL}`);

testFiles('a JSON-LD image with a percent-encoded traversal fails closed', {
  'index.html': mutateJsonLd((body) =>
    body.replace(/("image"\s*:\s*"https:\/\/jaredsburrows\.com)\/[^"]+"/, `$1${ENCODED_TRAVERSAL}"`)),
}, 1, 'escapes the site root');

testFiles('an og:image with a ../ traversal out of the repo fails closed', {
  'index.html': originalIndexHtml.replace(
    /(property="og:image" content="https:\/\/jaredsburrows\.com)\/[^"]+"/,
    `$1${TRAVERSAL}"`),
}, 1, `index.html references missing file ${TRAVERSAL}`);

// --- The same origin has several spellings, and a browser resolves each one here.
const GONE = '/static/image/avatar-gone.jpg';
const withOgImage = (value: string) =>
  originalIndexHtml.replace(PREVIEW_IMAGE, (_, lead) => `${lead}"${value}"`);
const withJsonLdImage = (value: string) =>
  mutateJsonLd((body) => body.replace(/("image"\s*:\s*)"[^"]+"/, `$1"${value}"`));
assert.notStrictEqual(withOgImage('x'), originalIndexHtml,
  'fixture assumption broken: no og:image content attribute to rewrite');
assert.notStrictEqual(withJsonLdImage('x'), originalIndexHtml,
  'fixture assumption broken: the JSON-LD block has no image field to rewrite');

// The third value is the spelling inside a JSON string, where a backslash is escaped.
for (const [origin, why, jsonOrigin = origin] of [
  ['//jaredsburrows.com', 'protocol-relative, which every scraper resolves against the page origin'],
  ['http://jaredsburrows.com', 'the legacy scheme, which redirects here rather than going elsewhere'],
  ['HTTPS://JaredsBurrows.COM', 'case variants, which no host comparison may be sensitive to'],
  ['https://jaredsburrows.com:443', 'the default port spelled out, which is the same origin'],
  ['https:/\\jaredsburrows.com', 'a backslash separator, which the URL parser normalises to /', 'https:/\\\\jaredsburrows.com'],
]) {
  testFiles(`an og:image of ${origin}${GONE} fails closed (${why})`,
    { 'index.html': withOgImage(`${origin}${GONE}`) },
    1, `index.html references missing file ${GONE}`);

  testFiles(`a JSON-LD image of ${origin}${GONE} fails closed (${why})`,
    { 'index.html': withJsonLdImage(`${jsonOrigin}${GONE}`) },
    1, `index.html JSON-LD block 1 references missing file ${GONE}`);
}

// These are other hosts, and so is a subdomain.
for (const offOrigin of [
  'https://jaredsburrows.com.evil.test',
  'https://notjaredsburrows.com',
  '//jaredsburrows.com.evil.test',
  'https://other.jaredsburrows.com',
  'https://example.com',
]) {
  testFiles(`an og:image of ${offOrigin}${GONE} is not treated as a local file`,
    { 'index.html': withOgImage(`${offOrigin}${GONE}`) },
    1, OFF_ORIGIN_IMAGE, 'references missing file');

  testFiles(`a JSON-LD image of ${offOrigin}${GONE} is not treated as a local file`,
    { 'index.html': withJsonLdImage(`${offOrigin}${GONE}`) }, 0);
}

// Text in a content="" attribute must not be read as a file name.
testFiles('a description that starts with a word and a colon is still prose',
  withDescription('Android: Kotlin, Gradle, and //100% coverage.'), 0);

testFiles('an api-catalog href of //jaredsburrows.com/api/nope.json fails closed', {
  '.well-known/api-catalog': originalCatalog.replace(
    'https://jaredsburrows.com/api/openapi.json', '//jaredsburrows.com/api/nope.json'),
}, 1, '.well-known/api-catalog entry 1 references missing file /api/nope.json');

testFiles('an api-catalog href on a lookalike host is not checked against this tree', {
  '.well-known/api-catalog': originalCatalog.replace(
    'https://jaredsburrows.com/api/openapi.json', 'https://jaredsburrows.com.evil.test/api/nope.json'),
}, 0);

testFiles('a robots.txt Agentmap of //jaredsburrows.com/.well-known/nope.json fails closed', {
  'robots.txt': originalRobots.replace(/^Agentmap:.*$/m, 'Agentmap: //jaredsburrows.com/.well-known/nope.json'),
}, 1, 'robots.txt Agentmap references missing file /.well-known/nope.json');

// --- A browser ends a script element at `</script` followed by a space or a slash, and
// comment markers change how it reads the rest.
const addJsonLdField = (field: string) =>
  mutateJsonLd((body) => body.replace(/("@type"\s*:)/, `${field},\n        $1`));
assert.notStrictEqual(addJsonLdField('"x": 1'), originalIndexHtml,
  'fixture assumption broken: the JSON-LD block has no @type to insert a field before');

for (const [breakout, why] of [
  ['</script  >', 'whitespace after the tag name ends it just as `>` does'],
  ['</script/>', 'a slash ends it too'],
  ['<!--', 'a comment opener moves the tokenizer into script-data-escaped state'],
  ['-->', 'and a comment closer moves it back out'],
  ['--!>', 'the comment-end-bang state ends a comment on --!> as surely as on -->'],
  ['<!-->', 'an abrupt-closed empty comment, caught by the <!-- branch'],
  ['<!--->', 'the same with the dash the comment-start-dash state swallows'],
]) {
  testFiles(`a JSON-LD string containing ${breakout} fails closed (${why})`, {
    'index.html': addJsonLdField(`"alternateName": "x${breakout}<script>alert(1)<\\/script>"`),
  }, 1, 'index.html JSON-LD block 1 contains a sequence that ends the script element early');
}

testFiles('a JSON-LD string with a correctly escaped <\\/script passes', {
  'index.html': addJsonLdField('"alternateName": "x<\\/script><script>alert(1)<\\/script>"'),
}, 0);

// --- A deeply nested block must be reported, and not overflow the stack and stop the checks
// after it. The missing auth.md proves that they still run.
const NESTED_LEVELS = 20000;
const nestedBlock = (levels: number) =>
  `{"@context": "https://schema.org", "@type": "Person", "deep": ${'{"a": '.repeat(levels)}1${'}'.repeat(levels)}}`;

testFiles(`a JSON-LD block nested ${NESTED_LEVELS} levels deep fails by name, and the checks after it still run`, {
  'index.html': withSecondBlock(nestedBlock(NESTED_LEVELS)),
  'auth.md': null,
}, 1, ['index.html JSON-LD block 2 nests more than', 'auth.md is missing']);

testFiles('an ordinarily nested JSON-LD block passes', {
  'index.html': withSecondBlock(nestedBlock(20)),
}, 0);
// --- /index.md, the markdown copy of the homepage.
const originalTalksJson = fs.readFileSync(path.join(repoRoot, 'api/talks.json'), 'utf8');
const ALTERNATE_LINK = '<link rel="alternate" type="text/markdown" href="/index.md">';
assert.ok(/^#[ \t]+\S/.test(originalIndexMd),
  'fixture assumption broken: index.md no longer starts with an ATX H1');
assert.ok(originalIndexHtml.includes(ALTERNATE_LINK),
  'fixture assumption broken: index.html no longer carries the rel=alternate markdown link verbatim');
assert.ok(/^\s+Vary:\s*Accept\b/m.test(originalHeaders),
  'fixture assumption broken: _headers no longer sets Vary: Accept');

testFiles('a missing index.md fails closed', { 'index.md': null }, 1, 'index.md is missing');

testFiles('index.md with front matter ahead of the H1 fails closed',
  { 'index.md': `---\ntitle: Jared Burrows\n---\n\n${originalIndexMd}` },
  1, 'does not start with an ATX H1');

testFiles('index.md whose title is an H2 fails closed',
  { 'index.md': originalIndexMd.replace(/^#[ \t]+/, '## ') },
  1, 'does not start with an ATX H1');

testFiles('a talk added to talks.js and api/talks.json but not index.md fails closed', (() => {
  const talk = { date: '2018-01-01', title: 'Unpublished Twin Talk', where: 'Nowhere', location: 'Nowhere, USA' };
  return {
    'static/js/talks.js': originalTalksJs.replace('window.TALKS = [',
      `window.TALKS = [\n  {\n    date: '${talk.date}',\n    title: '${talk.title}',\n    where: '${talk.where}',\n    location: '${talk.location}'\n  },`),
    'api/talks.json': `${JSON.stringify({ talks: [talk, ...JSON.parse(originalTalksJson).talks] }, null, 2)}\n`,
  };
})(), 1, 'does not list the talk "Unpublished Twin Talk"');

testFiles('a talk deleted from index.md alone fails closed',
  { 'index.md': originalIndexMd.split('\n').filter((line) => !line.includes('Make Your Build Great Again')).join('\n') },
  1, 'does not list the talk "Make Your Build Great Again"');

testFiles('index.html without the rel=alternate markdown link fails closed',
  { 'index.html': originalIndexHtml.replace(ALTERNATE_LINK, '') },
  1, 'no <link rel="alternate" type="text/markdown">');

testFiles('the rel=alternate link in the body rather than the head fails closed',
  { 'index.html': originalIndexHtml.replace(ALTERNATE_LINK, '').replace('<body>', `<body>\n    ${ALTERNATE_LINK}`) },
  1, 'no <link rel="alternate" type="text/markdown">');

// The link names a real file, so the missing-file check does not catch it.
testFiles('the rel=alternate link pointing at another markdown file fails closed',
  { 'index.html': originalIndexHtml.replace(ALTERNATE_LINK, ALTERNATE_LINK.replace('/index.md', '/auth.md')) },
  1, 'does not point at /index.md');

testFiles('dropping Vary: Accept from the "/" rule fails closed',
  { '_headers': originalHeaders.split('\n').filter((line) => line.trim() !== 'Vary: Accept').join('\n') },
  1, 'does not set Vary: Accept');

testFiles('Vary listing Accept alongside another field passes',
  { '_headers': originalHeaders.replace('Vary: Accept', 'Vary: Accept, Accept-Encoding') }, 0);

// --- Cross-Origin-Opener-Policy on every page, and never the two related headers.
const COOP_LINE = '  Cross-Origin-Opener-Policy: same-origin\n';
assert.equal(originalHeaders.split(COOP_LINE).length, 2,
  'fixture assumption broken: _headers no longer sets Cross-Origin-Opener-Policy: same-origin exactly once');
assert.ok(originalHeaders.includes('\n/\n'),
  'fixture assumption broken: _headers no longer has a "/" rule to move COOP onto');

testFiles('dropping COOP from the "/*" rule fails closed',
  { '_headers': originalHeaders.replace(COOP_LINE, '') },
  1, 'must set Cross-Origin-Opener-Policy: same-origin');

// same-origin-allow-popups is weaker: it keeps the opener for windows this site opens.
testFiles('a weaker COOP value fails closed',
  { '_headers': originalHeaders.replace(COOP_LINE, '  Cross-Origin-Opener-Policy: same-origin-allow-popups\n') },
  1, 'must set Cross-Origin-Opener-Policy: same-origin');

testFiles('COOP moved off "/*" onto "/" alone fails closed',
  { '_headers': originalHeaders.replace(COOP_LINE, '').replace('\n/\n', '\n/\n  Cross-Origin-Opener-Policy: same-origin\n') },
  1, 'must set Cross-Origin-Opener-Policy: same-origin');

// Header names are case-insensitive, so a lowercase one joins the value from /* too.
assert.ok(originalHeaders.includes('\n/api/*\n'),
  'fixture assumption broken: _headers no longer has an "/api/*" rule to override COOP on');
testFiles('a lowercase COOP override on "/api/*" fails closed',
  { '_headers': originalHeaders.replace('\n/api/*\n', '\n/api/*\n  cross-origin-opener-policy: unsafe-none\n') },
  1, ['Only "/*" may set it', 'Cross-Origin-Opener-Policy is set by overlapping rules /* and /api/*']);

testFiles('a lowercase duplicate of another "/*" header fails the overlap check',
  { '_headers': originalHeaders.replace('\n/api/*\n', '\n/api/*\n  x-content-type-options: nosniff\n') },
  1, 'X-Content-Type-Options is set by overlapping rules /* and /api/*');

testFiles('a lowercase Content-Type on "/api/*" fails the overlap check against "/api/"',
  { '_headers': originalHeaders.replace('\n/api/*\n', '\n/api/*\n  content-type: application/json\n') },
  1, 'is set by overlapping rules /api/ and /api/*');

for (const header of [
  'Cross-Origin-Embedder-Policy: require-corp',
  'Cross-Origin-Resource-Policy: same-origin',
  'cross-origin-embedder-policy: require-corp',
  'CROSS-ORIGIN-RESOURCE-POLICY: same-site',
]) {
  testFiles(`${header} on "/*" fails closed`,
    { '_headers': originalHeaders.replace(COOP_LINE, `${COOP_LINE}  ${header}\n`) },
    1, `sets ${header.split(':')[0]}`);
}

// --- HTML pages are served with an explicit charset.
const HTML_CONTENT_TYPE = '  Content-Type: text/html; charset=utf-8';
const API_INDEX_RULE = `\n/api/\n${HTML_CONTENT_TYPE}\n`;
assert.ok(/\n\/\n(?: {2}.+\n)*? {2}Content-Type: text\/html; charset=utf-8\n/.test(originalHeaders),
  'fixture assumption broken: the _headers "/" rule no longer sets Content-Type: text/html; charset=utf-8');
assert.ok(originalHeaders.includes(API_INDEX_RULE),
  'fixture assumption broken: _headers no longer has an exact /api/ rule with the charset');
assert.strictEqual(originalHeaders.split(HTML_CONTENT_TYPE).length - 1, 4,
  'fixture assumption broken: _headers sets the HTML Content-Type somewhere other than /, /api/, /blog/ and /blog/2*');

testFiles('dropping the charset Content-Type from the "/" rule fails closed',
  { '_headers': originalHeaders.replace(`  Vary: Accept\n${HTML_CONTENT_TYPE}\n`, '  Vary: Accept\n') },
  1, '"/" rule does not set "Content-Type: text/html; charset=utf-8"');

testFiles('dropping the /api/ rule fails closed',
  { '_headers': originalHeaders.replace(API_INDEX_RULE, '\n') },
  1, '"/api/" rule does not set "Content-Type: text/html; charset=utf-8"');

// Cloudflare already sends a bare text/html, so this changes nothing.
testFiles('a charset-less Content-Type on /api/ fails closed',
  { '_headers': originalHeaders.replace(API_INDEX_RULE, '\n/api/\n  Content-Type: text/html\n') },
  1, '"/api/" rule does not set "Content-Type: text/html; charset=utf-8"');

// /api/* also matches the JSON files, which are not HTML.
testFiles('the charset Content-Type on /api/* instead of /api/ fails closed',
  { '_headers': originalHeaders.replace(API_INDEX_RULE, '\n')
    .replace('/api/*\n  Cache-Control: public, max-age=3600', `/api/*\n  Cache-Control: public, max-age=3600\n${HTML_CONTENT_TYPE}`) },
  1, '"/api/" rule does not set "Content-Type: text/html; charset=utf-8"');

// --- / must not have a TTL. Cloudflare's cache ignores Vary, so a stored copy could give a
// browser the markdown.
const HOMEPAGE_RULE = '\n/\n  Link: </static/css/home.css>; rel=preload; as=style';
assert.ok(originalHeaders.includes(HOMEPAGE_RULE),
  'fixture assumption broken: the _headers "/" rule no longer starts with the home.css preload');

testFiles('a positive max-age on the "/" rule fails closed',
  { '_headers': originalHeaders.replace(HOMEPAGE_RULE, '\n/\n  Cache-Control: public, max-age=3600\n  Link: </static/css/home.css>; rel=preload; as=style') },
  1, "Cloudflare's cache ignores Vary");

testFiles('a positive s-maxage on the "/" rule fails closed',
  { '_headers': originalHeaders.replace(HOMEPAGE_RULE, '\n/\n  Cache-Control: public, s-maxage=60\n  Link: </static/css/home.css>; rel=preload; as=style') },
  1, "Cloudflare's cache ignores Vary");

// /* matches / too. The other Cache-Control lines are removed, so that only this check fails.
testFiles('a positive max-age on a glob that also matches "/" fails closed',
  { '_headers': `${originalHeaders.split('\n').filter((line) => !line.trim().startsWith('Cache-Control:')).join('\n')}`
      .replace('/*\n  X-Content-Type-Options: nosniff', '/*\n  Cache-Control: public, max-age=3600\n  X-Content-Type-Options: nosniff') },
  1, "Cloudflare's cache ignores Vary");

// The grammar allows only digits, but some caches read these as a number.
for (const ttl of ['60.0', '+600', '6e2', '0x10']) {
  testFiles(`a max-age of "${ttl}" on the "/" rule fails closed`,
    { '_headers': originalHeaders.replace(HOMEPAGE_RULE, `\n/\n  Cache-Control: public, max-age=${ttl}\n  Link: </static/css/home.css>; rel=preload; as=style`) },
    1, "Cloudflare's cache ignores Vary");
}

testFiles('pinning max-age=0, must-revalidate on "/" passes',
  { '_headers': originalHeaders.replace(HOMEPAGE_RULE, '\n/\n  Cache-Control: public, max-age=0, must-revalidate\n  Link: </static/css/home.css>; rel=preload; as=style') },
  0);

// Other ways to let a cache keep a copy. Cloudflare reads its own two headers first, and the
// stale-* directives apply after max-age runs out.
const HOMEPAGE_TTL_FORMS = [
  ['CDN-Cache-Control', 'CDN-Cache-Control: public, max-age=600'],
  ['Cloudflare-CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control: public, max-age=600'],
  ['stale-while-revalidate', 'Cache-Control: public, max-age=0, stale-while-revalidate=600'],
  ['stale-if-error', 'Cache-Control: public, max-age=0, stale-if-error=600'],
  ['a quoted max-age', 'Cache-Control: public, max-age="600"'],
  ['a far-future Expires', 'Expires: Thu, 31 Dec 2099 23:59:59 GMT'],
];
for (const [what, header] of HOMEPAGE_TTL_FORMS) {
  testFiles(`${what} on the "/" rule fails closed`,
    { '_headers': originalHeaders.replace(HOMEPAGE_RULE, `\n/\n  ${header}\n  Link: </static/css/home.css>; rel=preload; as=style`) },
    1, "Cloudflare's cache ignores Vary");
}

// None of these lets a cache reuse the page. `Expires: 0` means already expired.
const HOMEPAGE_NO_TTL_FORMS = [
  'CDN-Cache-Control: no-store',
  'Cloudflare-CDN-Cache-Control: public, max-age=0, must-revalidate',
  'Cache-Control: public, max-age="0"',
  'Cache-Control: public, max-age=0, stale-while-revalidate=0',
  'Expires: 0',
];
for (const header of HOMEPAGE_NO_TTL_FORMS) {
  testFiles(`"${header}" on the "/" rule passes`,
    { '_headers': originalHeaders.replace(HOMEPAGE_RULE, `\n/\n  ${header}\n  Link: </static/css/home.css>; rel=preload; as=style`) },
    0);
}

// Those paths have one version each, so a TTL is fine.
testFiles('the unmodified TTLs on /static/* and /api/* still pass',
  { '_headers': originalHeaders }, 0);

// --- index.md is written by hand, so it must match the files it repeats.
assert.ok(SUMMARY_BLOCKQUOTE.join('\n').includes('mobile and cloud products'),
  'fixture assumption broken: the summary blockquote no longer says "mobile and cloud products"');
testFiles('editing the twin summary away from the meta description fails closed',
  { 'index.md': originalIndexMd.replace('mobile and cloud products', 'mobile products') },
  1, "summary blockquote is not index.html's meta description");

testFiles('editing the meta description away from the twin summary fails closed',
  { 'index.html': originalIndexHtml.replace(META_DESCRIPTION, 'Jared Burrows — software engineer.') },
  1, "summary blockquote is not index.html's meta description");

// Markdown renders a line break in a blockquote as a space.
testFiles('re-wrapping the twin summary onto one line passes',
  { 'index.md': originalIndexMd.replace(SUMMARY_BLOCKQUOTE.join('\n'), `> ${META_DESCRIPTION}`) },
  0);

testFiles('a summary that is no longer a blockquote fails closed',
  { 'index.md': originalIndexMd.replace(SUMMARY_BLOCKQUOTE.join('\n'),
    SUMMARY_BLOCKQUOTE.map((line) => line.replace(/^>[ \t]?/, '')).join('\n')) },
  1, 'has no summary blockquote under its H1');

testFiles('a talk deleted from talks.js but left in index.md fails closed', (() => {
  const remaining = JSON.parse(originalTalksJson).talks.filter((talk: Talk) => talk.title !== 'Make Your Build Great Again');
  assert.strictEqual(remaining.length, JSON.parse(originalTalksJson).talks.length - 1,
    'fixture assumption broken: talks.js no longer publishes "Make Your Build Great Again"');
  return {
    'static/js/talks.js': `window.TALKS = ${JSON.stringify(remaining, null, 2)};\n`,
    'api/talks.json': `${JSON.stringify({ talks: remaining }, null, 2)}\n`,
  };
})(), 1, 'lists a talk "Make Your Build Great Again" that static/js/talks.js does not publish');

// Two talks share this title, so the headings are counted.
testFiles('dropping one of the two same-titled talk headings fails closed',
  { 'index.md': originalIndexMd.replace('### The Road to Single Dex\n\nGDG SF Meetup', 'GDG SF Meetup') },
  1, 'lists the talk "The Road to Single Dex" 1 time(s) but static/js/talks.js publishes it 2 time(s)');

testFiles('a talk title kept only in prose outside the Talks section fails closed',
  { 'index.md': `${originalIndexMd.replace('### Make Your Build Great Again\n\n', '')}\nSee also Make Your Build Great Again.\n` },
  1, 'does not list the talk "Make Your Build Great Again"');

// --- /llms.txt, the link index (llmstxt.org).
assert.ok(/^# /.test(originalLlmsTxt),
  'fixture assumption broken: llms.txt no longer starts with an ATX H1');

testFiles('a missing llms.txt fails closed', { 'llms.txt': null }, 1, 'llms.txt is missing');

testFiles('llms.txt with front matter ahead of the H1 fails closed',
  { 'llms.txt': `---\ntitle: Jared Burrows\n---\n\n${originalLlmsTxt}` },
  1, 'does not start with an ATX H1');

testFiles('llms.txt whose title is an H2 fails closed',
  { 'llms.txt': originalLlmsTxt.replace(/^#[ \t]+/, '## ') },
  1, 'does not start with an ATX H1');

testFiles('llms.txt losing its summary blockquote fails closed',
  { 'llms.txt': originalLlmsTxt.replace(`${SUMMARY_BLOCKQUOTE.join('\n')}\n\n`, '') },
  1, 'has no summary blockquote under its H1');

testFiles('llms.txt summary drifting from the meta description fails closed',
  { 'llms.txt': originalLlmsTxt.replace(SUMMARY_BLOCKQUOTE.join('\n'),
    () => '> Android engineer. Speaker. Maintainer.') },
  1, 'is not index.html\'s meta description verbatim');

testFiles('an absolute llms.txt link to a file that does not exist fails closed',
  { 'llms.txt': originalLlmsTxt.replace('/api/openapi.json', '/api/openapi-v2.json') },
  1, 'references missing file');

testFiles('a root-relative llms.txt link to a file that does not exist fails closed',
  { 'llms.txt': `${originalLlmsTxt}\n- [Ghost](/api/ghost.json): not a file this site serves.\n` },
  1, 'references missing file');

testFiles('an off-origin llms.txt link to a path this tree has no file for passes',
  { 'llms.txt': `${originalLlmsTxt}\n- [Elsewhere](https://other.jaredsburrows.com/nothing-here): another host.\n` }, 0);

testFiles('an llms.txt link inside a fenced block is not a reference', {
  'llms.txt': `${originalLlmsTxt}\n\`\`\`\n- [Example](/api/example.json): how an entry looks.\n\`\`\`\n`,
}, 0);

// --- MCP server card.
const CARD_PATHS = [
  'mcp/server-card',
  '.well-known/mcp/server-card.json',
  '.well-known/mcp.json',
];
const originalCard = fs.readFileSync(path.join(repoRoot, 'mcp/server-card'), 'utf8');
const originalMcpSource = fs.readFileSync(path.join(repoRoot, 'src/mcp.mts'), 'utf8');
const originalRedirects = fs.readFileSync(path.join(repoRoot, '_redirects'), 'utf8');

/** The card with one change, written to all three paths so that they still match. */
const allCards = (transform: (card: any) => void): Record<string, string> => {
  const card = JSON.parse(originalCard);
  transform(card);
  const text = `${JSON.stringify(card, null, 2)}\n`;
  return Object.fromEntries(CARD_PATHS.map((name) => [name, text]));
};

testFiles('a card copy that drifts from the canonical one fails the build',
  { '.well-known/mcp.json': originalCard.replace('"1.0.0"', '"9.9.9"') },
  1, 'byte-identical');

testFiles('a missing card copy fails the build',
  { '.well-known/mcp.json': null },
  1, '.well-known/mcp.json is missing');

testFiles('an endpoint that disagrees with remotes[0].url fails the build',
  allCards((card) => { card.endpoint = 'https://jaredsburrows.com/mcp-v2'; }),
  1, 'disagrees with remotes[0].url');

testFiles('a remotes url that is not the route the Worker serves fails the build',
  allCards((card) => { card.remotes[0].url = 'https://jaredsburrows.com/api/mcp'; }),
  1, 'but the Worker serves');

testFiles('a card advertising a tool the server does not export fails the build',
  allCards((card) => { card.capabilities.tools = ['list_talks', 'get_talk', 'search_talks']; }),
  1, '"search_talks" that src/mcp.mts does not export');

testFiles('a card that drops a tool the server exports fails the build',
  allCards((card) => { card.capabilities.tools = ['list_talks']; }),
  1, 'does not advertise');

testFiles('a card version that disagrees with SERVER_VERSION fails the build',
  allCards((card) => { card.version = '2.0.0'; card.serverInfo.version = '2.0.0'; }),
  1, 'disagrees with SERVER_VERSION');

testFiles('a card claiming a protocol revision the server does not implement fails the build',
  allCards((card) => { card.remotes[0].supportedProtocolVersions = ['2025-06-18']; }),
  1, 'the only revision src/mcp.mts implements');

testFiles('a wrong $schema fails the build',
  allCards((card) => { card.$schema = 'https://example.invalid/card.json'; }),
  1, 'SEP-2127 schema pins it to');

testFiles('a name that is not reverse-DNS with one slash fails the build',
  allCards((card) => { card.name = 'talks'; card.serverInfo.name = 'talks'; }),
  1, 'reverse-DNS with exactly one slash');

testFiles('renaming a tool in the server without updating the card fails the build',
  { 'src/mcp.mts': originalMcpSource.replace("name: 'get_talk',", "name: 'fetch_talk',") },
  1, 'does not advertise');

testFiles('dropping the Content-Type rule on the extensionless card fails the build',
  { '_headers': originalHeaders.replace(
      '/mcp/server-card\n  Content-Type: application/mcp-server-card+json\n',
      '/mcp/server-card\n') },
  1, 'Content-Type: application/mcp-server-card+json on /mcp/server-card');

testFiles('dropping CORS from a card path fails the build',
  { '_headers': originalHeaders.replace(
      '/.well-known/mcp.json\n  Content-Type: application/mcp-server-card+json\n  Access-Control-Allow-Origin: *',
      '/.well-known/mcp.json\n  Content-Type: application/mcp-server-card+json') },
  1, 'Access-Control-Allow-Origin');

testFiles('a _redirects rule shadowing /mcp fails the build',
  { '_redirects': `${originalRedirects}/mcp /api/talks.json 302\n` },
  1, 'would shadow the MCP endpoint');

testFiles('a manifest entry with the wrong media type fails the build',
  (() => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, '.well-known/ard.json'), 'utf8'));
    const entry = manifest.entries.find((candidate: { identifier: string }) => candidate.identifier.includes(':mcp:'));
    entry.type = 'application/json';
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    return { '.well-known/ard.json': text, '.well-known/ai-catalog.json': text };
  })(),
  1, 'application/mcp-server-card+json');


// --- Agent Skills index. It has the SHA-256 of the SKILL.md it lists.
const crypto: typeof import('crypto') = require('crypto');
const SKILLS_INDEX = '.well-known/agent-skills/index.json';
const originalSkillsIndex = fs.readFileSync(path.join(repoRoot, SKILLS_INDEX), 'utf8');
const SKILL_URL: string = JSON.parse(originalSkillsIndex).skills[0].url;
const SKILL_MD = SKILL_URL.replace(/^\//, '');
const originalSkillMd = fs.readFileSync(path.join(repoRoot, SKILL_MD), 'utf8');
const sha256 = (text: string) => `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`;
assert.strictEqual(JSON.parse(originalSkillsIndex).skills.length, 1,
  `fixture assumption broken: ${SKILLS_INDEX} no longer lists exactly one skill`);
for (const expected of ['https://jaredsburrows.com/mcp\n', '`get_talk`', 'https://jaredsburrows.com/api/openapi.json']) {
  assert.ok(originalSkillMd.includes(expected),
    `fixture assumption broken: ${SKILL_MD} no longer contains ${JSON.stringify(expected)}`);
}

const withSkillsIndex = (mutate: (index: any) => void): Record<string, string> => {
  const index = JSON.parse(originalSkillsIndex);
  mutate(index);
  return { [SKILLS_INDEX]: `${JSON.stringify(index, null, 2)}\n` };
};

// A changed SKILL.md with its new digest, so that only the check under test fails.
const withSkillMd = (text: string): Record<string, string> => ({
  [SKILL_MD]: text,
  ...withSkillsIndex((index) => { index.skills[0].digest = sha256(text); }),
});

const REWORDED_SKILL = originalSkillMd.replace('Quote the abstracts as written.', 'Quote the abstracts verbatim.');
assert.notStrictEqual(REWORDED_SKILL, originalSkillMd, `fixture assumption broken: ${SKILL_MD} lost the sentence this fixture rewords`);

testFiles('a SKILL.md edited without updating the index digest fails, and names the digest to paste',
  { [SKILL_MD]: REWORDED_SKILL },
  1, ['hashes to', sha256(REWORDED_SKILL)]);

testFiles('the same edit with the digest updated passes',
  withSkillMd(REWORDED_SKILL), 0);

testFiles('a digest in upper-case hex fails closed',
  withSkillsIndex((index) => { index.skills[0].digest = index.skills[0].digest.toUpperCase().replace('SHA256', 'sha256'); }),
  1, 'hashes to');

testFiles('a missing skills index fails the build',
  { [SKILLS_INDEX]: null },
  1, `${SKILLS_INDEX} is missing`);

testFiles('a skills index that is not valid JSON fails the build',
  { [SKILLS_INDEX]: originalSkillsIndex.replace(/\}\s*$/, '') },
  1, `${SKILLS_INDEX} is not valid JSON`);

testFiles('a skills index that is valid JSON but not an object fails the build',
  { [SKILLS_INDEX]: 'null\n' },
  1, 'is not a JSON object');

testFiles('an unrecognised $schema fails the build',
  withSkillsIndex((index) => { index.$schema = 'https://schemas.agentskills.io/discovery/0.1.0/schema.json'; }),
  1, 'skip an index they do not recognise');

testFiles('an index listing no skills fails the build',
  withSkillsIndex((index) => { index.skills = []; }),
  1, 'advertises no skill at all');

testFiles('a skill name outside the naming rule fails the build',
  withSkillsIndex((index) => { index.skills[0].name = 'Jared_Burrows-Talks'; }),
  1, 'A skill name is 1-64 characters');

testFiles('a skill name with a doubled hyphen fails the build',
  withSkillsIndex((index) => { index.skills[0].name = 'jaredsburrows--talks'; }),
  1, 'A skill name is 1-64 characters');

testFiles('the same skill listed twice fails the build',
  withSkillsIndex((index) => { index.skills.push({ ...index.skills[0] }); }),
  1, 'repeats the name');

testFiles('an archive entry fails closed, because nothing here can read inside one',
  withSkillsIndex((index) => { index.skills[0].type = 'archive'; }),
  1, 'Only "skill-md" is checked here');

testFiles('a description past the 1024-character limit fails the build',
  withSkillsIndex((index) => { index.skills[0].description = 'x'.repeat(1025); }),
  1, 'needs a description of 1-1024 characters');

testFiles('a skill entry with no url fails the build',
  withSkillsIndex((index) => { delete index.skills[0].url; }),
  1, 'has no url');

testFiles('a skill hosted on another origin fails closed, because its digest cannot be checked',
  withSkillsIndex((index) => { index.skills[0].url = `https://cdn.example.com${SKILL_URL}`; }),
  1, 'The digest can only be checked against a file in this tree');

testFiles('a skill url naming a file that does not exist fails the build',
  withSkillsIndex((index) => { index.skills[0].url = '/.well-known/agent-skills/renamed/SKILL.md'; }),
  1, 'references missing file /.well-known/agent-skills/renamed/SKILL.md');

// The URL parser removes the `..`, so this is reported as a missing file.
testFiles('a skill url that walks out of the site with .. fails closed',
  withSkillsIndex((index) => { index.skills[0].url = TRAVERSAL; }),
  1, `references missing file ${ESCAPE_TARGET}`);

testFiles('a skill url with a percent-encoded traversal fails closed',
  withSkillsIndex((index) => { index.skills[0].url = ENCODED_TRAVERSAL; }),
  1, 'escapes the site root');

// A relative url resolves against the index's own URL (RFC 3986).
testFiles('a url relative to the index resolves to the same file and passes',
  withSkillsIndex((index) => { index.skills[0].url = SKILL_URL.replace('/.well-known/agent-skills/', ''); }),
  0);

testFiles('a SKILL.md whose frontmatter name disagrees with the index fails the build',
  withSkillMd(originalSkillMd.replace(/^name: .*$/m, 'name: talks')),
  1, 'frontmatter name "talks" disagrees');

testFiles('a SKILL.md whose frontmatter description has drifted from the index fails the build',
  withSkillMd(originalSkillMd.replace(/^description: /m, 'description: In short: ')),
  1, 'frontmatter description disagrees');

testFiles('a SKILL.md with no frontmatter fails the build',
  withSkillMd(originalSkillMd.replace(/^---\n[\s\S]*?\n---\n/, '')),
  1, 'does not open with a YAML frontmatter block');

testFiles('a skill pointing at a file this site no longer serves fails the build',
  withSkillMd(originalSkillMd.replace('https://jaredsburrows.com/api/openapi.json', 'https://jaredsburrows.com/api/openapi-v2.json')),
  1, 'references missing file /api/openapi-v2.json');

testFiles('a skill telling agents to fetch a missing endpoint from a code block fails the build',
  withSkillMd(originalSkillMd.replace('GET https://jaredsburrows.com/api/talks.json', 'GET https://jaredsburrows.com/api/v2/talks.json')),
  1, 'references missing file /api/v2/talks.json');

testFiles('renaming a tool in the server without updating the skill fails the build',
  { 'src/mcp.mts': originalMcpSource.replace("name: 'get_talk',", "name: 'fetch_talk',") },
  1, 'without naming `fetch_talk`');

testFiles('a skill that stops naming a tool the server exports fails the build',
  withSkillMd(originalSkillMd.split('`get_talk`').join('the second tool')),
  1, 'without naming `get_talk`');

testFiles('a protocol revision the skill does not name fails the build',
  { 'src/mcp.mts': originalMcpSource.replace("PROTOCOL_VERSION = '2026-07-28'", "PROTOCOL_VERSION = '2099-01-01'") },
  1, 'without naming `2099-01-01`');


// --- OAuth metadata. The documents say that this origin supports nothing, and each test makes
// one of those statements false.
const OAUTH_RESOURCE = '.well-known/oauth-protected-resource';
const OAUTH_SERVER = '.well-known/oauth-authorization-server';
const JWKS = 'oauth/jwks.json';
const originalOauthResource = fs.readFileSync(path.join(repoRoot, OAUTH_RESOURCE), 'utf8');
const originalOauthServer = fs.readFileSync(path.join(repoRoot, OAUTH_SERVER), 'utf8');
const originalWrangler = fs.readFileSync(path.join(repoRoot, 'wrangler.jsonc'), 'utf8');
const originalOauthSource = fs.readFileSync(path.join(repoRoot, 'src/oauth.mts'), 'utf8');
for (const route of ['"/oauth/authorize"', '"/oauth/token"']) {
  assert.ok(originalWrangler.includes(route), `fixture assumption broken: wrangler.jsonc no longer routes ${route}`);
}

/** One metadata document with one change. */
const withOauth = (name: string, original: string, mutate: (document: any) => void): Record<string, string> => {
  const document = JSON.parse(original);
  mutate(document);
  return { [name]: `${JSON.stringify(document, null, 2)}\n` };
};
const withResource = (mutate: (document: any) => void) => withOauth(OAUTH_RESOURCE, originalOauthResource, mutate);
const withServer = (mutate: (document: any) => void) => withOauth(OAUTH_SERVER, originalOauthServer, mutate);

testFiles('advertising a grant type nothing implements fails the build',
  withServer((server) => { server.grant_types_supported = ['authorization_code']; }),
  1, 'lists grant_types_supported ["authorization_code"]');

testFiles('advertising a response type nothing implements fails the build',
  withServer((server) => { server.response_types_supported = ['code']; }),
  1, 'lists response_types_supported ["code"]');

// RFC 8414 reads a missing list as authorization_code and implicit.
testFiles('leaving grant_types_supported out, which a client reads as the default grants, fails the build',
  withServer((server) => { delete server.grant_types_supported; }),
  1, 'must state grant_types_supported as an explicit empty array');

testFiles('claiming the resource accepts bearer tokens in a header fails the build',
  withResource((resource) => { resource.bearer_methods_supported = ['header']; }),
  1, 'lists bearer_methods_supported ["header"]');

testFiles('leaving bearer_methods_supported out, which says nothing either way, fails the build',
  withResource((resource) => { delete resource.bearer_methods_supported; }),
  1, 'must state bearer_methods_supported as an explicit empty array');

testFiles('advertising a scope on the resource fails the build',
  withResource((resource) => { resource.scopes_supported = ['talks:read']; }),
  1, 'lists scopes_supported ["talks:read"]');

testFiles('advertising a scope on the authorization server fails the build',
  withServer((server) => { server.scopes_supported = ['openid']; }),
  1, 'lists scopes_supported ["openid"]');

testFiles('publishing a signing key fails the build',
  { [JWKS]: '{"keys":[{"kty":"OKP","crv":"Ed25519","x":"11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"}]}\n' },
  1, 'must be exactly an empty key set');

testFiles('a key set that is not a key set fails the build',
  { [JWKS]: '{}\n' },
  1, 'must be exactly an empty key set');

testFiles('a missing key set fails the build',
  { [JWKS]: null },
  1, 'references missing file /oauth/jwks.json');

// --- The two documents have to describe one deployment: this origin.
testFiles('a resource identifier that is not this origin fails the build',
  withResource((resource) => { resource.resource = 'https://api.jaredsburrows.com'; }),
  1, 'tells a client to discard metadata whose resource is not the one it asked about');

// A trailing slash makes a different identifier: both RFCs compare the strings.
testFiles('an issuer with a trailing slash fails the build',
  { ...withServer((server) => { server.issuer = 'https://jaredsburrows.com/'; }),
    ...withResource((resource) => { resource.authorization_servers = ['https://jaredsburrows.com/']; }) },
  1, 'tells a client to discard metadata whose issuer is not the one it asked about');

testFiles('a resource that points at an authorization server the other document does not describe fails the build',
  withResource((resource) => { resource.authorization_servers = ['https://accounts.example.com']; }),
  1, 'is not exactly the issuer in');

testFiles('a missing protected-resource document fails the build',
  { [OAUTH_RESOURCE]: null },
  1, `${OAUTH_RESOURCE} is missing`);

testFiles('a missing authorization-server document fails the build',
  { [OAUTH_SERVER]: null },
  1, `${OAUTH_SERVER} is missing`);

testFiles('an authorization-server document that is not valid JSON fails the build',
  { [OAUTH_SERVER]: originalOauthServer.replace(/\}\s*$/, '') },
  1, `${OAUTH_SERVER} is not valid JSON`);

// --- Every endpoint the metadata names has to be one the Worker answers.
testFiles('an endpoint the Worker is not routed for fails the build',
  { 'wrangler.jsonc': originalWrangler.replace(', "/oauth/token"', '') },
  1, 'names token_endpoint /oauth/token, but wrangler.jsonc run_worker_first does not route that path');

testFiles('an endpoint renamed in the metadata alone fails the build',
  withServer((server) => { server.token_endpoint = 'https://jaredsburrows.com/oauth2/token'; }),
  1, ['run_worker_first does not route that path', 'src/oauth.mts does not handle that path']);

testFiles('an endpoint renamed in the Worker alone fails the build',
  { 'src/oauth.mts': originalOauthSource.replace("'/oauth/authorize'", "'/oauth2/authorize'") },
  1, 'names authorization_endpoint /oauth/authorize, but src/oauth.mts does not handle that path');

testFiles('a registration endpoint added to the metadata with nothing behind it fails the build',
  withServer((server) => { server.registration_endpoint = 'https://jaredsburrows.com/oauth/register'; }),
  1, 'names registration_endpoint /oauth/register');

testFiles('an endpoint on another origin fails the build',
  withServer((server) => { server.token_endpoint = 'https://auth.example.com/token'; }),
  1, 'token_endpoint is "https://auth.example.com/token", which is not a URL on');

testFiles('metadata with no token endpoint at all fails the build',
  withServer((server) => { delete server.token_endpoint; }),
  1, 'has no token_endpoint');

testFiles('a documentation link to a file this site does not serve fails the build',
  withServer((server) => { server.service_documentation = 'https://jaredsburrows.com/docs/oauth.md'; }),
  1, 'references missing file /docs/oauth.md');

for (const name of [OAUTH_RESOURCE, OAUTH_SERVER]) {
  const rule = `/${name}\n  Content-Type: application/json\n`;
  assert.ok(originalHeaders.includes(rule), `fixture assumption broken: _headers no longer types /${name}`);
  testFiles(`dropping the Content-Type rule on the extensionless /${name} fails the build`,
    { '_headers': originalHeaders.replace(rule, `/${name}\n`) },
    1, `Content-Type: application/json on /${name}`);
}


// --- A2A Agent Card.
const AGENT_CARD = '.well-known/agent-card.json';
const originalAgentCard = fs.readFileSync(path.join(repoRoot, AGENT_CARD), 'utf8');
const originalA2aSource = fs.readFileSync(path.join(repoRoot, 'src/a2a.mts'), 'utf8');
assert.ok(originalWrangler.includes(', "/a2a"'), 'fixture assumption broken: wrangler.jsonc no longer routes "/a2a"');
const withCard = (mutate: (card: any) => void): Record<string, string> => {
  const card = JSON.parse(originalAgentCard);
  mutate(card);
  return { [AGENT_CARD]: `${JSON.stringify(card, null, 2)}\n` };
};

testFiles('a missing agent card fails the build',
  { [AGENT_CARD]: null },
  1, `${AGENT_CARD} is missing`);

testFiles('an agent card that is not valid JSON fails the build',
  { [AGENT_CARD]: originalAgentCard.replace(/\}\s*$/, '') },
  1, `${AGENT_CARD} is not valid JSON`);

for (const member of ['name', 'description', 'version']) {
  testFiles(`an agent card with no ${member} fails the build`,
    withCard((card) => { delete card[member]; }),
    1, `${AGENT_CARD} has no ${member}`);
}

testFiles('an agent card with no supportedInterfaces fails the build',
  withCard((card) => { card.supportedInterfaces = []; }),
  1, 'has no supportedInterfaces');

testFiles('a card URL the Worker is not routed for fails the build',
  { 'wrangler.jsonc': originalWrangler.replace(', "/a2a"', '') },
  1, 'url names /a2a, but wrangler.jsonc run_worker_first does not route that path');

testFiles('a card URL renamed in the card alone fails the build',
  withCard((card) => { card.supportedInterfaces[0].url = 'https://jaredsburrows.com/a2a/v1'; }),
  1, ['url names /a2a/v1, but src/a2a.mts serves "/a2a"', 'run_worker_first does not route that path']);

testFiles('a card URL on another origin fails the build',
  withCard((card) => { card.supportedInterfaces[0].url = 'https://agent.example.com/a2a'; }),
  1, 'which is not an https URL on');

testFiles('a binding the server does not speak fails the build',
  withCard((card) => { card.supportedInterfaces[0].protocolBinding = 'GRPC'; }),
  1, 'implements the JSONRPC binding only');

testFiles('a protocol revision the server does not implement fails the build',
  withCard((card) => { card.supportedInterfaces[0].protocolVersion = '0.3'; }),
  1, 'protocolVersion is "0.3"');

testFiles('a card version that drifts from AGENT_VERSION fails the build',
  withCard((card) => { card.version = '2.0.0'; }),
  1, 'disagrees with AGENT_VERSION');

testFiles('a skill the router does not know fails the build',
  withCard((card) => { card.skills.push({ id: 'search-talks', name: 'Search', description: 'x', tags: ['x'] }); }),
  1, 'The card and the router disagree');

testFiles('a skill renamed in src/a2a.mts alone fails the build',
  { 'src/a2a.mts': originalA2aSource.replace("'get-talk'] as const", "'talk'] as const") },
  1, 'The card and the router disagree');

testFiles('a skill with no tags fails the build',
  withCard((card) => { delete card.skills[0].tags; }),
  1, 'skills[0] has no tags');

testFiles('claiming streaming fails the build',
  withCard((card) => { card.capabilities.streaming = true; }),
  1, 'claims capabilities.streaming');

testFiles('a card icon this site does not serve fails the build',
  withCard((card) => { card.iconUrl = 'https://jaredsburrows.com/static/image/agent.png'; }),
  1, 'references missing file https://jaredsburrows.com/static/image/agent.png');

// --- Canonical URLs: every page in sitemap.xml names itself once, in the canonical and in
// og:url.
const originalApiHtml = fs.readFileSync(path.join(repoRoot, 'api/index.html'), 'utf8');
const originalSitemap = fs.readFileSync(path.join(repoRoot, 'sitemap.xml'), 'utf8');
const API_CANONICAL = '<link rel="canonical" href="https://jaredsburrows.com/api/">';
const API_OG_URL = '<meta property="og:url" content="https://jaredsburrows.com/api/">';
for (const tag of [API_CANONICAL, API_OG_URL]) {
  assert.ok(originalApiHtml.includes(tag), `fixture assumption broken: api/index.html has no ${tag}`);
}
assert.ok(originalSitemap.includes('<loc>https://jaredsburrows.com/api/</loc>'),
  'fixture assumption broken: sitemap.xml no longer lists /api/');

testFiles('a page with no canonical fails the build',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, '') },
  1, 'api/index.html has 0 <link rel="canonical"> elements');

testFiles('a canonical that names another page fails the build',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, '<link rel="canonical" href="https://jaredsburrows.com/">') },
  1, 'api/index.html canonical is "https://jaredsburrows.com/"');

testFiles('a second canonical fails the build',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, `${API_CANONICAL}\n    ${API_CANONICAL}`) },
  1, 'api/index.html has 2 <link rel="canonical"> elements');

testFiles('a canonical that exists only inside an HTML comment does not count',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, `<!-- ${API_CANONICAL} -->`) },
  1, 'api/index.html has 0 <link rel="canonical"> elements');

testFiles('an og:url that disagrees with the canonical fails the build',
  { 'api/index.html': originalApiHtml.replace(API_OG_URL, '<meta property="og:url" content="https://jaredsburrows.com/">') },
  1, 'api/index.html og:url is "https://jaredsburrows.com/"');

testFiles('the homepage is held to the same rule',
  { 'index.html': originalIndexHtml.replace('<link rel="canonical" href="https://jaredsburrows.com/">', '') },
  1, 'index.html has 0 <link rel="canonical"> elements');

testFiles('a page dropped from sitemap.xml fails the build',
  { 'sitemap.xml': originalSitemap.replace('<loc>https://jaredsburrows.com/api/</loc>', '<loc>https://jaredsburrows.com/</loc>') },
  1, 'sitemap.xml does not list https://jaredsburrows.com/api/');

testFiles('a sitemap entry with no canonical page behind it fails the build',
  { 'sitemap.xml': originalSitemap.replace('<loc>https://jaredsburrows.com/api/</loc>', '<loc>https://jaredsburrows.com/api/</loc><loc>https://jaredsburrows.com/talks/</loc>') },
  1, 'sitemap.xml lists https://jaredsburrows.com/talks/');

// HTML allows single-quoted and bare attribute values too.
for (const [spelling, canonical, ogUrl] of [
  ['single-quoted', "<link rel='canonical' href='https://jaredsburrows.com/'>", "<meta property='og:url' content='https://jaredsburrows.com/'>"],
  ['unquoted', '<link rel=canonical href=https://jaredsburrows.com/>', '<meta property=og:url content=https://jaredsburrows.com/>'],
]) {
  testFiles(`a second canonical that is ${spelling} fails the build`,
    { 'api/index.html': originalApiHtml.replace(API_CANONICAL, `${canonical}\n    ${API_CANONICAL}`) },
    1, 'api/index.html has 2 <link rel="canonical"> elements');
  testFiles(`a second og:url that is ${spelling} fails the build`,
    { 'api/index.html': originalApiHtml.replace(API_OG_URL, `${ogUrl}\n    ${API_OG_URL}`) },
    1, 'api/index.html has 2 og:url meta elements');
}

testFiles('a lone canonical in single quotes is still the canonical',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, "<link rel='canonical' href='https://jaredsburrows.com/api/'>") },
  0);

// Text inside a quoted value is not an attribute, and a `>` there does not end the tag.
testFiles('an attribute quoted inside another attribute is not counted',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, `<meta name="note" content="a > b rel=canonical property=og:url">\n    ${API_CANONICAL}`) },
  0);

testFiles('a sitemap entry that exists only inside an XML comment does not count',
  { 'sitemap.xml': originalSitemap.replace(/<url>\s*<loc>https:\/\/jaredsburrows\.com\/api\/<\/loc>[\s\S]*?<\/url>/, (entry) => `<!-- ${entry} -->`) },
  1, 'sitemap.xml does not list https://jaredsburrows.com/api/');

// Comment markers that a browser might split differently fail the build.
const COMMENT_MARKERS = 'has nested, overlapping or unterminated comment markers';
for (const [why, overrides, file] of [
  ['overlapping markers in a page',
    { 'api/index.html': originalApiHtml.replace(API_CANONICAL, `${API_CANONICAL}\n    <!-<!-- x -->- <link rel="canonical" href="https://jaredsburrows.com/"> -->`) },
    'api/index.html'],
  ['an unterminated comment near the end of a page',
    { 'api/index.html': originalApiHtml.replace('</body>', '<!-- never closed\n  </body>') },
    'api/index.html'],
  ['an unterminated comment in sitemap.xml',
    { 'sitemap.xml': originalSitemap.replace('</urlset>', '<!-- never closed\n</urlset>') },
    'sitemap.xml'],
] as Array<[string, Record<string, string>, string]>) {
  testFiles(`${why} fails the build`, overrides, 1, `${file} ${COMMENT_MARKERS}`);
}

testFiles('several comments on one line, one quoting an opening marker, still pass',
  { 'api/index.html': originalApiHtml.replace(API_CANONICAL, `<!-- a --><!-- b <!-- c -->${API_CANONICAL}<!---->`) },
  0);

// 404.html is served at any depth, so a relative reference that works at /gone breaks at
// /a/b.
const originalNotFoundHtml = fs.readFileSync(path.join(repoRoot, '404.html'), 'utf8');
for (const [spelling, attribute] of [
  ['double-quoted', 'href="static/css/home.css"'],
  ['single-quoted', "href='static/css/home.css'"],
  ['dot-relative', 'href="./static/css/home.css"'],
]) {
  testFiles(`a relative reference on the 404 page fails the build (${spelling})`,
    { '404.html': originalNotFoundHtml.replace('href="/static/css/home.css"', attribute) },
    1, '404.html is served at any depth');
}

testFiles('absolute, fragment and root-relative references on the 404 page pass',
  { '404.html': originalNotFoundHtml.replace('<a href="/">', '<a href="https://jaredsburrows.com/api/">API</a> <a href="#top">top</a> <a href="/">') },
  0);

// --- References on /api/ are checked too, and relative ones resolve against /api/.
testFiles('the /api/ page referencing a missing stylesheet fails the build',
  { 'api/index.html': originalApiHtml.replace('href="/static/css/home.css"', 'href="/static/css/api.css"') },
  1, 'api/index.html references missing file /static/css/api.css');

testFiles('a relative reference on /api/ resolves against /api/',
  { 'api/index.html': originalApiHtml.replace('href="/api/openapi.json"', 'href="openapi.json"') },
  0);

testFiles('a relative reference on /api/ that only exists at the site root fails the build',
  { 'api/index.html': originalApiHtml.replace('href="/api/openapi.json"', 'href="robots.txt"') },
  1, 'api/index.html references missing file robots.txt');

// --- Talks in the markup. index.html must contain exactly what talks.js renders to.
const TALKS_DRIFT = 'index.html: the talks list is not what static/js/talks.js renders to';
// One talk's markup, found by its indentation.
const talkBlocks = originalIndexHtml.match(/\n {10}<div class="talk"[\s\S]*?\n {10}<\/div>/g) ?? [];
assert.ok(talkBlocks.length >= 2, 'fixture assumption broken: index.html no longer has at least two talk rows, ten spaces deep');
const [newestTalkBlock, nextTalkBlock] = talkBlocks as [string, string];
// The same edit everywhere but in index.html, so that only index.html is out of date.
const withTalkData = (from: string, to: string): Record<string, string> => {
  for (const [name, text] of [['static/js/talks.js', originalTalksJs], ['api/talks.json', originalTalksJson]]) {
    assert.ok(text.includes(from), `fixture assumption broken: ${name} no longer contains ${JSON.stringify(from)}`);
  }
  return {
    'static/js/talks.js': originalTalksJs.replaceAll(from, () => to),
    'api/talks.json': originalTalksJson.replaceAll(from, () => to),
    'index.md': originalIndexMd.replaceAll(from, () => to),
  };
};

testFiles('a talk row edited in index.html alone fails the build',
  { 'index.html': originalIndexHtml.replace('<span class="vn">GDG SF Meetup</span>', '<span class="vn">GDG San Francisco</span>') },
  1, TALKS_DRIFT);

testFiles('a talk edited in talks.js alone fails the build and prints the markup to paste',
  withTalkData('GDG SF Meetup', 'GDG San Francisco'),
  1, [TALKS_DRIFT, '<span class="vn">GDG San Francisco</span>']);

testFiles('a talk missing from index.html fails the build',
  { 'index.html': originalIndexHtml.replace(newestTalkBlock, '') },
  1, [TALKS_DRIFT, `has ${talkBlocks.length - 1} elements with class="talk"`]);

// home.js does not sort the rows.
testFiles('talk rows out of order fail the build',
  { 'index.html': originalIndexHtml.replace(newestTalkBlock + nextTalkBlock, () => nextTalkBlock + newestTalkBlock) },
  1, TALKS_DRIFT);

// talks.js may list the talks in any order, and the page is newest first.
const oldestFirst = [...JSON.parse(originalTalksJson).talks].reverse();
testFiles('talks listed oldest first in the data still match the newest-first markup',
  {
    'static/js/talks.js': `window.TALKS = ${JSON.stringify(oldestFirst)};\n`,
    'api/talks.json': JSON.stringify({ talks: oldestFirst }),
  },
  0);

for (const row of ['<div class="talk"></div>', '<div class="talk extra"></div>', "<div class='extra talk'></div>", '<div class=talk></div>']) {
  testFiles(`a talk row outside the rendered list fails the build: ${row}`,
    { 'index.html': originalIndexHtml.replace('<footer>', () => `${row}\n      <footer>`) },
    1, `has ${talkBlocks.length + 1} elements with class="talk"`);
}

testFiles('a talk row inside an HTML comment is not counted',
  { 'index.html': originalIndexHtml.replace('<footer>', () => '<!-- <div class="talk"></div> -->\n      <footer>') },
  0);

// --- The touch icon, and the link home on the 404 page.
for (const [page, html, line] of [
  ['index.html', originalIndexHtml, '<link rel="apple-touch-icon" href="apple-touch-icon.png">'],
  ['404.html', originalNotFoundHtml, '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'],
  ['api/index.html', originalApiHtml, '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'],
  ['404.html', originalNotFoundHtml, '<a href="/">go to Jared Burrows\'s homepage</a>'],
] as const) {
  assert.ok(html.includes(line), `fixture assumption broken: ${page} has no ${line}`);
  testFiles(`${page} without ${line} fails the build`, { [page]: html.replace(line, '') }, 1, `${page} does not contain ${line}`);
  testFiles(`${page} with ${line} in a comment fails the build`, { [page]: html.replace(line, `<!-- ${line} -->`) }, 1, `${page} does not contain ${line}`);
}

// The number of rows is right here, so only the comparison can fail.
const talksListBlock = originalIndexHtml.match(/ {8}<div id="talks-list">[\s\S]*?\n {8}<\/div>/)?.[0] ?? '';
assert.ok(talksListBlock.includes('data-youtube="rvwAlbtbtmM"'), 'fixture assumption broken: index.html has no #talks-list element eight spaces deep');
testFiles('the rendered list inside a comment does not vouch for an edited live one',
  { 'index.html': originalIndexHtml.replace(talksListBlock, () =>
    `<!--\n${talksListBlock}\n-->\n${talksListBlock.replace('data-youtube="rvwAlbtbtmM"', 'data-youtube="xxxxxxxxxxx"')}`) },
  1, TALKS_DRIFT);

testFiles('talk text is compared in its escaped form',
  { ...withTalkData('Gradle Summit', 'R&D <Summit>'), 'index.html': originalIndexHtml.replaceAll('Gradle Summit', 'R&amp;D &lt;Summit&gt;') },
  0);

testFiles('unescaped talk text in index.html fails the build',
  { ...withTalkData('Gradle Summit', 'R&D <Summit>'), 'index.html': originalIndexHtml.replaceAll('Gradle Summit', 'R&D <Summit>') },
  1, TALKS_DRIFT);

testFiles('an ampersand in an event link is escaped in its href',
  {
    ...withTalkData('https://summit.gradle.com/', 'https://summit.gradle.com/?a=1&b=2'),
    'index.html': originalIndexHtml.replaceAll('https://summit.gradle.com/', 'https://summit.gradle.com/?a=1&amp;b=2'),
  },
  0);

testFiles('a talk row written as a button fails the build',
  { 'index.html': originalIndexHtml.replace('<span class="talk-row">', '<button class="talk-row" type="button" disabled>') },
  1, TALKS_DRIFT);

testFiles('a talk row without its heading fails the build',
  { 'index.html': originalIndexHtml.replace('<h3>', '').replace('</h3>', '') },
  1, TALKS_DRIFT);

// --- The talks in the JSON-LD and in index.md.
const DECK_DRIFT = 'the slide decks in the JSON-LD @graph are not what static/js/talks.js renders to';
testFiles('an abstract edited in the JSON-LD alone fails the build and prints the nodes to paste',
  { 'index.html': originalIndexHtml.replace('"abstract": "Slow builds', '"abstract": "Fast builds') },
  1, [DECK_DRIFT, '"abstract": "Slow builds have been plaguing'], TALKS_DRIFT);
testFiles('a slide deck missing from the JSON-LD fails the build',
  { 'index.html': originalIndexHtml.replace('"@type": "PresentationDigitalDocument"', '"@type": "CreativeWork"') },
  1, DECK_DRIFT);

// The decks' public pages. The player address is only for the embed.
for (const [id, page] of [
  ['0ed2bc571973430abe73af6c1d82e7cf', 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gdg-san-francisco-meetup'],
  ['f87003a516e24a9fb11fcc119e535450', 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gradle-summit-2017'],
  ['4206b3835eb141ba84cb91cb95cef7f6', 'https://speakerdeck.com/jaredsburrows/make-your-build-great-again-droidconsf-2017'],
]) {
  assert.ok(originalIndexHtml.includes(`"url": "${page}"`), `fixture assumption broken: the JSON-LD does not give ${page}`);
  testFiles(`the player address of ${id} in the JSON-LD fails the build`,
    { 'index.html': originalIndexHtml.replace(`"url": "${page}"`, `"url": "https://speakerdeck.com/player/${id}"`) },
    1, [DECK_DRIFT, `"url": "${page}"`]);
}
// Two decks share a title, so their pages are easy to mix up.
const GDG_PAGE = 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gdg-san-francisco-meetup';
const SUMMIT_PAGE = 'https://speakerdeck.com/jaredsburrows/the-road-to-single-dex-gradle-summit-2017';
testFiles('the pages of two decks with one title, swapped, fail the build',
  { 'index.html': originalIndexHtml.replaceAll(GDG_PAGE, 'SWAP').replaceAll(SUMMIT_PAGE, GDG_PAGE).replaceAll('SWAP', SUMMIT_PAGE) },
  1, DECK_DRIFT);

testFiles('a deck shown at two talks is one node in the JSON-LD', (() => {
  const [gdg, summit] = ['0ed2bc571973430abe73af6c1d82e7cf', 'f87003a516e24a9fb11fcc119e535450'];
  const summitNode = originalIndexHtml.match(/,\n {10}\{\n {12}"@type": "PresentationDigitalDocument",\n {12}"@id": "[^"]*#slides-f87003a5[\s\S]*?\n {10}\}/)?.[0] ?? '';
  assert.ok(summitNode, 'fixture assumption broken: the Gradle Summit deck is not a JSON-LD node ten spaces deep');
  return {
    ...withTalkData(gdg, summit),
    'index.html': originalIndexHtml.replace(summitNode, '').replaceAll(gdg, summit).replace(GDG_PAGE, SUMMIT_PAGE),
  };
})(), 0);
const NEW_DECK = '0123456789abcdef0123456789abcdef';
testFiles('a new slide deck with no page recorded fails the build and says where to add it',
  {
    ...withTalkData('4206b3835eb141ba84cb91cb95cef7f6', NEW_DECK),
    'index.html': originalIndexHtml.replaceAll('4206b3835eb141ba84cb91cb95cef7f6', NEW_DECK),
  },
  1, `DECK_PAGES has no page for the slide deck ${NEW_DECK} of "Make Your Build Great Again"`, DECK_DRIFT);

testFiles('a Person without the full name fails the build',
  { 'index.html': originalIndexHtml.replace('            "alternateName": "Jared Scott Burrows",\n', '') },
  1, 'index.html JSON-LD has no Person whose alternateName is "Jared Scott Burrows"');

testFiles('an abstract edited in index.md alone fails the build and prints the entries to paste',
  { 'index.md': originalIndexMd.replace('Slow builds have been plaguing', 'Fast builds have been plaguing') },
  1, ['index.md: the talks are not what static/js/talks.js renders to', 'Slow builds have been plaguing']);

testFiles('an abstract missing from index.md fails the build',
  { 'index.md': originalIndexMd.split('\n').filter((line) => !line.startsWith('Slow builds')).join('\n') },
  1, 'index.md: the talks are not what static/js/talks.js renders to');

// This talk has no slides, so the JSON-LD gets no node for it.
testFiles('a talk with only its required fields renders in every copy', (() => {
  const talk = { date: '2018-01-01', title: 'Bare Talk', where: 'Nowhere' };
  const talks = [talk, ...JSON.parse(originalTalksJson).talks];
  const row = ['<div class="talk">', '  <h3>', '    <span class="talk-row">',
    '      <time class="dt" datetime="2018-01-01">Jan 2018</time>', '      <span class="tt">Bare Talk</span>',
    '      <span class="vn">Nowhere</span>', '      <span class="tg" aria-hidden="true">+</span>', '    </span>', '  </h3>',
    '  <div class="talk-panel">', '    <div class="talk-inner">', '      <div class="talk-body">', '      </div>', '    </div>', '  </div>', '</div>',
  ].map((line) => `          ${line}\n`).join('');
  return {
    'static/js/talks.js': `window.TALKS = ${JSON.stringify(talks)};\n`,
    'api/talks.json': JSON.stringify({ talks }),
    'index.html': originalIndexHtml
      .replace('<div id="talks-list">\n', (open) => `${open}${row}`),
    'index.md': originalIndexMd.replace('### The Road to Single Dex', (heading) => `### Bare Talk\n\nNowhere, 2018-01-01.\n\n${heading}`),
  };
})(), 0);

// --- The entities are in one @graph and linked by @id.
testFiles('an entity moved to a script block of its own fails the build', (() => {
  const site = originalIndexHtml.match(/ {10}\{\n {12}"@type": "WebSite",[\s\S]*?\n {10}\},\n/)?.[0] ?? '';
  assert.ok(site, 'fixture assumption broken: the @graph has no WebSite node ten spaces deep');
  const alone = JSON.stringify({ '@context': 'https://schema.org', ...JSON.parse(site.trim().replace(/,$/, '')) });
  return {
    'index.html': originalIndexHtml.replace(site, '')
      .replace('<!-- End Schema Meta Data -->', () => `<script type="application/ld+json">${alone}</script>`),
  };
})(), 1, 'no WebSite whose @id is');
for (const [what, from, to, message] of [
  ['the Person @id', '"@id": "https://jaredsburrows.com/#person",\n            "name"', '"name"', 'no Person whose @id is'],
  ['the WebSite @id', '"@id": "https://jaredsburrows.com/#website",\n            "name"', '"name"', 'no WebSite whose @id is'],
  ['the WebSite publisher', '"publisher": { "@id": "https://jaredsburrows.com/#person" }', '"publisher": { "@id": "https://jaredsburrows.com/#me" }', 'no WebSite whose publisher is'],
  ['the ProfilePage mainEntity', '"mainEntity": { "@id": "https://jaredsburrows.com/#person" }', '"mainEntity": { "@id": "https://jaredsburrows.com/#Person" }', 'no ProfilePage whose mainEntity is'],
  ['the ProfilePage isPartOf', '"isPartOf": { "@id": "https://jaredsburrows.com/#website" }', '"isPartOf": "https://jaredsburrows.com/"', 'no ProfilePage whose isPartOf is'],
] as const) {
  assert.ok(originalIndexHtml.includes(from), `fixture assumption broken: index.html JSON-LD no longer contains ${from}`);
  testFiles(`a broken link between entities fails the build: ${what}`,
    { 'index.html': originalIndexHtml.replace(from, () => to) },
    1, message);
}

// --- A link that opens a new tab tells a screen reader so.
testFiles('a new-tab link without its description fails the build',
  { 'index.html': originalIndexHtml.replace('rel="me noopener" aria-describedby="new-tab"', 'rel="me noopener"') },
  1, 'index.html link to https://burrowsapps.com opens a new tab without aria-describedby="new-tab"');
testFiles('new-tab links with nothing to point at fail the build',
  { 'index.html': originalIndexHtml.replace('<p id="new-tab" hidden>Opens in a new tab</p>', '') },
  1, 'index.html has links that open a new tab and no element with id="new-tab"');
testFiles('the rule covers /api/ too',
  { 'api/index.html': originalApiHtml.replace('<a href="/">go', '<a href="/" target="_blank">go') },
  1, ['api/index.html has links that open a new tab', 'api/index.html link to / opens a new tab']);

// --- The open-source list, in index.html, index.md and llms.txt.
const PROJECT_LINE = 'Gradle plugin that generates an HTML license report for your project.';
for (const [name, text] of [['index.html', originalIndexHtml], ['index.md', originalIndexMd], ['llms.txt', originalLlmsTxt]] as const) {
  assert.ok(text.includes(PROJECT_LINE), `fixture assumption broken: ${name} no longer describes gradle-license-plugin as ${JSON.stringify(PROJECT_LINE)}`);
  testFiles(`a project reworded in ${name} alone fails the build`,
    // Skips the JSON-LD copy, which comes first in index.html and has its own check.
    { [name]: text.replace(new RegExp(`(?<!")${PROJECT_LINE}`), 'A Gradle plugin.') },
    1, 'the "## Open source" section is not what index.html lists');
}
for (const [name, text] of [['index.md', originalIndexMd], ['llms.txt', originalLlmsTxt]] as const) {
  testFiles(`a project missing from ${name} fails the build and prints the lines to paste`,
    { [name]: text.split('\n').filter((line) => !line.startsWith('- [kmp-template]')).join('\n') },
    1, [`${name}: the "## Open source" section`, '- [kmp-template](https://github.com/jaredsburrows/kmp-template)']);
  testFiles(`a project only ${name} lists fails the build`,
    { [name]: text.replace('- [kmp-template]', '- [old-repo](https://github.com/jaredsburrows/old-repo): Retired.\n- [kmp-template]') },
    1, `${name}: the "## Open source" section`);
}
const PROJECTS_END = '        </nav>\n      </div>\n      <div class="talks">';
assert.ok(originalIndexHtml.includes(PROJECTS_END), 'fixture assumption broken: the open-source list no longer ends right before the talks');
for (const description of ['<span class="d">Uses <code>x</code>.</span>', '<span class="d x">Uses x.</span>']) {
  testFiles(`a project row the check cannot read fails the build: ${description}`,
    { 'index.html': originalIndexHtml.replace(PROJECTS_END, () => `<a href="https://github.com/jaredsburrows/x"><span class="t">x</span>${description}</a>\n${PROJECTS_END}`) },
    1, '5 links in <div class="projects">, but only 4 can be read');
}
testFiles('an ampersand in a project line is compared unescaped', {
  'index.html': originalIndexHtml.replace(`"${PROJECT_LINE}"`, '"Licenses & <reports>."').replace(PROJECT_LINE, 'Licenses &amp; &lt;reports&gt;.'),
  'index.md': originalIndexMd.replace(PROJECT_LINE, 'Licenses & <reports>.'),
  'llms.txt': originalLlmsTxt.replace(PROJECT_LINE, 'Licenses & <reports>.'),
}, 0);
testFiles('a homepage without the open-source section fails the build',
  { 'index.html': originalIndexHtml.replace('<div class="projects">', '<div>') },
  1, 'index.html has no <div class="projects"> with rows in it');

// --- The experience list, in index.html and index.md.
const JOB_DRIFT = 'index.md: the "## Experience" section is not what index.html lists';
const JOB_LINE = '- Nike: Android Consultant, 2024. A cross-platform analytics SDK for the Nike and SNKRS apps.';
const JOBS_END = '        </ul>\n      </div>\n      <div class="projects">';
assert.ok(originalIndexMd.includes(`${JOB_LINE}\n`), 'fixture assumption broken: index.md no longer lists the Nike job that way');
assert.ok(originalIndexHtml.includes(JOBS_END), 'fixture assumption broken: the experience list no longer ends right before the open-source list');
for (const [cell, from, to] of [
  ['company', '<span class="t">Nike</span>', '<span class="t">Nike, Inc.</span>'],
  ['role', '<span class="role">Software Engineer II</span>', '<span class="role">Software Engineer</span>'],
  ['years', '<span class="yrs">2024</span>', '<span class="yrs">2023</span>'],
  ['work', '<span class="d">A cross-platform analytics SDK for', '<span class="d">An analytics SDK for'],
] as const) {
  assert.ok(originalIndexHtml.includes(from), `fixture assumption broken: index.html no longer contains ${from}`);
  testFiles(`a job's ${cell} changed in index.html alone fails the build`,
    { 'index.html': originalIndexHtml.replace(from, to) },
    1, JOB_DRIFT);
}
testFiles('a job missing from index.md fails the build and prints the lines to paste',
  { 'index.md': originalIndexMd.replace(`${JOB_LINE}\n`, '') },
  1, [JOB_DRIFT, JOB_LINE]);
testFiles('a job only index.md lists fails the build',
  { 'index.md': originalIndexMd.replace(JOB_LINE, `${JOB_LINE}\n- Example: Intern, 2011. Retired.`) },
  1, JOB_DRIFT);
testFiles('jobs in another order in index.md fail the build',
  { 'index.md': originalIndexMd.replace(`${JOB_LINE}\n`, '').replace('- Adobe: ', `${JOB_LINE}\n- Adobe: `) },
  1, JOB_DRIFT);
for (const [what, item] of [
  ['a link', '<li><span class="t"><a href="/">X</a></span><span class="role">R</span><span class="yrs">2011</span><span class="d">W.</span></li>'],
  ['no years', '<li><span class="t">X</span><span class="role">R</span><span class="d">W.</span></li>'],
]) {
  testFiles(`a job the check cannot read fails the build: ${what}`,
    { 'index.html': originalIndexHtml.replace(JOBS_END, () => `          ${item}\n${JOBS_END}`) },
    1, '8 items in <div class="jobs">, but only 7 can be read');
}
testFiles('the experience list without its role fails the build',
  { 'index.html': originalIndexHtml.replace('<ul role="list">', '<ul>') },
  1, 'the list in <div class="jobs"> is not <ul role="list">');
testFiles('a homepage without the experience section fails the build',
  { 'index.html': originalIndexHtml.replace('<div class="jobs">', '<div>') },
  1, 'index.html has no <div class="jobs"> with rows in it');

// --- The jobs and the projects in the JSON-LD.
const JOBS_DRIFT = 'the jobs in the JSON-LD Person are not the ones in <div class="jobs">';
const PROJECTS_DRIFT = 'the projects in the JSON-LD @graph are not the ones in <div class="projects">';
/** The page with one edit to its JSON-LD. */
const withGraph = (edit: (graph: any[]) => void, html = originalIndexHtml): string =>
  html.replace(/(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/, (_, open, body, close) => {
    const data = JSON.parse(body);
    edit(data['@graph']);
    return `${open}${JSON.stringify(data)}${close}`;
  });
const ofType = (graph: any[], type: string) => graph.find((node) => node['@type'] === type);
/** One edit to a job in the rows and in index.md, so that only the JSON-LD is out of date. */
const withJob = (rows: [string, string], line: [string, string]) => {
  assert.ok(originalIndexHtml.includes(rows[0]) && originalIndexMd.includes(line[0]), `fixture assumption broken: no job reads ${line[0]}`);
  return { 'index.html': originalIndexHtml.replace(...rows), 'index.md': originalIndexMd.replace(...line) };
};

testFiles('a job whose role changed on the page fails the build and prints the block to paste',
  withJob(['<span class="role">Software Engineer II</span>', '<span class="role">Senior Engineer</span>'], ['Software Engineer II', 'Senior Engineer']),
  1, [JOBS_DRIFT, '"name": "Senior Engineer"'], JOB_DRIFT);
testFiles('a job whose work changed on the page fails the build and prints the block to paste',
  withJob(['<span class="d">Yammer for Android, now Viva Engage.', '<span class="d">Yammer.'], ['Yammer for Android, now Viva Engage.', 'Yammer.']),
  1, [JOBS_DRIFT, '"description": "Yammer."'], JOB_DRIFT);
testFiles('an ampersand in a job is compared unescaped', (() => {
  const site = withJob(['<span class="role">Software Engineer II</span>', '<span class="role">R&amp;D Engineer</span>'], ['Software Engineer II', 'R&D Engineer']);
  return {
    'index.html': withGraph((graph) => {
      ofType(graph, 'Person').hasOccupation[4].hasOccupation = { '@type': 'Occupation', name: 'R&D Engineer', description: 'Yammer & more.' };
    }, site['index.html'].replace('<span class="d">Yammer for Android, now Viva Engage.', '<span class="d">Yammer &amp; more.')),
    'index.md': site['index.md'].replace('Yammer for Android, now Viva Engage.', 'Yammer & more.'),
  };
})(), 0);
testFiles('a job that has ended moves from worksFor to alumniOf and gets an end date', (() => {
  const site = withJob(['2025–present', '2025–2026'], ['2025–present', '2025–2026']);
  return {
    ...site,
    'index.html': withGraph((graph) => {
      const person = ofType(graph, 'Person');
      person.alumniOf.unshift(person.worksFor);
      delete person.worksFor;
      person.hasOccupation[0].endDate = '2026';
    }, site['index.html']),
  };
})(), 0);
testFiles('two current employers are both in worksFor', (() => {
  const site = withJob(['2018–2023', '2018–present'], ['2018–2023', '2018–present']);
  return {
    ...site,
    'index.html': withGraph((graph) => {
      const person = ofType(graph, 'Person');
      person.worksFor = [person.worksFor, person.alumniOf.shift()];
      delete person.hasOccupation[3].endDate;
    }, site['index.html']),
  };
})(), 0);
testFiles('two jobs at one company are one employer, current if the newer job is', (() => {
  const site = withJob(['<span class="t">Google</span>', '<span class="t">Adobe</span>'], ['- Google', '- Adobe']);
  return {
    ...site,
    'index.html': withGraph((graph) => { ofType(graph, 'Person').alumniOf.shift(); }, site['index.html']),
  };
})(), 0);
testFiles('a current consulting client is an occupation and not an employer', (() => {
  const site = withJob(['<span class="yrs">2025</span>', '<span class="yrs">2025–present</span>'], ['Consultant, 2025.', 'Consultant, 2025–present.']);
  return {
    ...site,
    'index.html': withGraph((graph) => { delete ofType(graph, 'Person').hasOccupation[1].endDate; }, site['index.html']),
  };
})(), 0);
testFiles('a new consulting client needs no address',
  withJob(['<span class="t">Nike</span>', '<span class="t">Example</span>'], ['- Nike', '- Example']),
  0);
testFiles('a consulting client listed as an employer in the JSON-LD fails the build',
  { 'index.html': withGraph((graph) => ofType(graph, 'Person').alumniOf.unshift({ '@type': 'Organization', name: 'Nike', url: 'https://www.nike.com/' })) },
  1, JOBS_DRIFT);
testFiles('years with a hyphen fail the build and say how to write them',
  withJob(['2018–2023', '2018-2023'], ['2018–2023', '2018-2023']),
  1, 'the years of the Google job are "2018-2023"', JOBS_DRIFT);
testFiles('an employer with no address recorded fails the build and says where to add it',
  withJob(['<span class="t">Yahoo</span>', '<span class="t">Example</span>'], ['- Yahoo', '- Example']),
  1, 'COMPANY_SITES has no address for "Example"', JOBS_DRIFT);
testFiles('a character reference the check does not decode fails the build',
  withJob(['>Software Engineer II', '>Engineer&rsquo;s Engineer'], ['Software Engineer II', 'Engineer&rsquo;s Engineer']),
  1, 'a job or project row has &rsquo;');

testFiles('a project reworded everywhere but in the JSON-LD fails the build and prints the nodes to paste',
  Object.fromEntries([['index.html', originalIndexHtml], ['index.md', originalIndexMd], ['llms.txt', originalLlmsTxt]]
    .map(([name, text]) => [name, text.replace(new RegExp(`(?<!")${PROJECT_LINE}`), 'Licenses.')])),
  1, [PROJECTS_DRIFT, '"description": "Licenses."'], 'the "## Open source" section');
testFiles('a project only the JSON-LD lists fails the build',
  { 'index.html': withGraph((graph) => graph.push({ ...ofType(graph, 'SoftwareSourceCode'), name: 'old-repo' })) },
  1, PROJECTS_DRIFT);

testFiles('the blocks printed for rows with markup characters can be pasted as they are', (() => {
  const [work, line] = ['Yammer for Android, now Viva Engage.', PROJECT_LINE];
  const site: Record<string, string> = {
    'index.html': originalIndexHtml.replace(`>${work}`, '>Turns POMs --&gt; HTML.').replace(`>${line}`, '>Reads &lt;!-- and &lt;/script&gt;.'),
    'index.md': originalIndexMd.replace(work, 'Turns POMs --> HTML.').replace(line, 'Reads <!-- and </script>.'),
    'llms.txt': originalLlmsTxt.replace(line, 'Reads <!-- and </script>.'),
  };
  const { stderr } = runValidator(site);
  const jobs = stderr.match(/^ {12}"worksFor"[\s\S]*?^ {12}\],\n(?! {12}")/m)?.[0] ?? '';
  const projects = stderr.match(/^ {10}\{\n {12}"@type": "SoftwareSourceCode"[\s\S]*^ {10}\}$/m)?.[0] ?? '';
  assert.ok(jobs && projects, `the validator printed no blocks to paste:\n${stderr}`);
  site['index.html'] = site['index.html']
    .replace(/^ {12}"worksFor"[\s\S]*?(?=^ {12}"sameAs")/m, () => jobs)
    .replace(/^ {10}\{\n {12}"@type": "SoftwareSourceCode"[\s\S]*?(?=,\n {10}\{\n {12}"@type": "PresentationDigitalDocument")/m, () => projects);
  return site;
})(), 0);

// --- When the page changed, and the blog it links to.
testFiles('a lastmod of / moved without the ProfilePage fails the build',
  { 'sitemap.xml': originalSitemap.replace(/<lastmod>[^<]+/, '<lastmod>2030-01-02T00:00:00+00:00') },
  1, 'no ProfilePage whose dateModified is "2030-01-02T00:00:00+00:00"');
testFiles('a sitemap with no lastmod for / fails the build',
  { 'sitemap.xml': originalSitemap.replace(/\s*<lastmod>[^<]+<\/lastmod>/, '') },
  1, 'sitemap.xml has no lastmod right after the loc of /');
const BLOG_ROW = originalIndexHtml.match(/ {8}<a href="\/blog\/">[\s\S]*?<\/a>\n/)?.[0] ?? '';
assert.ok(BLOG_ROW, 'fixture assumption broken: the homepage has no row that links to /blog/');
testFiles('a blog named otherwise in the JSON-LD than on the page fails the build',
  { 'index.html': originalIndexHtml.replace(BLOG_ROW, BLOG_ROW.replace('Blog', 'Writing')) },
  1, ['no WebSite whose hasPart is', '"name":"Writing"']);
testFiles('a blog in the JSON-LD that the page does not link to fails the build',
  { 'index.html': originalIndexHtml.replace(BLOG_ROW, '') },
  1, 'the page has no row that links to /blog/');
testFiles('a page with no blog at all needs none in the JSON-LD',
  { 'index.html': withGraph((graph) => { delete ofType(graph, 'WebSite').hasPart; }, originalIndexHtml.replace(BLOG_ROW, '')) },
  0);

// --- One spelling per profile, and the links llms.txt must have.
const LINKEDIN = 'https://www.linkedin.com/in/jaredsburrows';
for (const [name, text] of [['index.html', originalIndexHtml], ['index.md', originalIndexMd], ['llms.txt', originalLlmsTxt]] as const) {
  const respelled = text.replace(LINKEDIN, LINKEDIN.replace('www.', ''));
  assert.notEqual(respelled, text, `fixture assumption broken: ${name} no longer links ${LINKEDIN}`);
  testFiles(`a second spelling of a profile URL in ${name} fails the build`,
    { [name]: respelled },
    1, 'One profile, one URL');
}
testFiles('a trailing slash is a second spelling too',
  { 'index.md': originalIndexMd.replace('https://burrowsapps.com)', 'https://burrowsapps.com/)') },
  1, 'index.md spells a profile https://burrowsapps.com/, but index.html links it as https://burrowsapps.com');

for (const target of ['https://jaredsburrows.com/api/', 'mailto:jaredsburrows@gmail.com', 'https://jaredsburrows.com/.well-known/security.txt']) {
  assert.ok(originalLlmsTxt.includes(`](${target})`), `fixture assumption broken: llms.txt no longer links ${target}`);
  testFiles(`llms.txt without a link to ${target} fails the build`,
    { 'llms.txt': originalLlmsTxt.replaceAll(`](${target})`, '](https://example.com/)') },
    1, `llms.txt does not link ${target}`);
}

// --- Both markdown documents link to the MCP server and the A2A agent.
for (const [name, text, prefix] of [['index.md', originalIndexMd, ''], ['llms.txt', originalLlmsTxt, 'https://jaredsburrows.com']] as const) {
  for (const target of ['/mcp/server-card', '/.well-known/agent-card.json']) {
    assert.ok(text.includes(`](${prefix}${target})`), `fixture assumption broken: ${name} no longer links ${prefix}${target}`);
    testFiles(`${name} without a link to ${target} fails the build`,
      { [name]: text.replaceAll(`](${prefix}${target})`, '](https://example.com/)') },
      1, `${name} does not link ${prefix}${target}`);
  }
}

// --- twitter:url and twitter:domain match the canonical.
for (const [page, html, url] of [['index.html', originalIndexHtml, 'https://jaredsburrows.com/'], ['api/index.html', originalApiHtml, 'https://jaredsburrows.com/api/']] as const) {
  for (const [name, value] of [['twitter:url', url], ['twitter:domain', 'jaredsburrows.com']]) {
    const tag = `<meta name="${name}" content="${value}">`;
    assert.ok(html.includes(tag), `fixture assumption broken: ${page} has no ${tag}`);
    testFiles(`${page} without ${name} fails the build`, { [page]: html.replace(tag, '') }, 1, `${page} ${name} is []`);
    testFiles(`${page} with a wrong ${name} fails the build`,
      { [page]: html.replace(tag, `<meta name="${name}" content="https://example.com/">`) },
      1, `${page} ${name} is ["https://example.com/"]`);
  }
}

// --- index.md names the homepage as canonical, in its response header.
const TWIN_RULE = '/index.md\n  Link: <https://jaredsburrows.com/>; rel="canonical"\n';
assert.ok(originalHeaders.includes(`\n${TWIN_RULE}`), 'fixture assumption broken: _headers has no canonical rule for /index.md');
testFiles('dropping the canonical from /index.md fails the build',
  { '_headers': originalHeaders.replace(TWIN_RULE, '') },
  1, '_headers "/index.md" rule does not set');
testFiles('a canonical on /index.md that names itself fails the build',
  { '_headers': originalHeaders.replace(TWIN_RULE, TWIN_RULE.replace('.com/>', '.com/index.md>')) },
  1, '_headers "/index.md" rule does not set');

// --- Every other spelling of a canonical URL redirects to it with a 301. The asset router
// would send a 307, which tells a crawler to keep the old URL.
for (const rule of ['/index.html / 301', '/index / 301', '/api/index.html /api/ 301', '/api/index /api/ 301', '/api /api/ 301']) {
  assert.ok(originalRedirects.includes(`\n${rule}\n`), `fixture assumption broken: _redirects has no "${rule}" line`);
}

testFiles('dropping the /index.html redirect fails the build',
  { '_redirects': originalRedirects.replace('\n/index.html / 301\n', '\n') },
  1, '_redirects has no rule for /index.html');

testFiles('a temporary redirect to a canonical URL fails the build',
  { '_redirects': originalRedirects.replace('/api/index.html /api/ 301', '/api/index.html /api/ 302') },
  1, '_redirects sends /api/index.html to /api/ with 302');

// Cloudflare treats a missing status as 302.
testFiles('a redirect with no status fails the build',
  { '_redirects': originalRedirects.replace('/api/index.html /api/ 301', '/api/index.html /api/') },
  1, '_redirects sends /api/index.html to /api/ with no status (a 302)');

testFiles('a redirect to a page other than its own canonical URL fails the build',
  { '_redirects': originalRedirects.replace('/api/index.html /api/ 301', '/api/index.html / 301') },
  1, '_redirects sends /api/index.html to / with 301');

for (const [source, target] of [['/index', '/'], ['/api/index', '/api/'], ['/api', '/api/']]) {
  const rule = `\n${source} ${target} 301\n`;
  testFiles(`dropping the ${source} redirect fails the build`,
    { '_redirects': originalRedirects.replace(rule, '\n') },
    1, `_redirects has no rule for ${source}. `);
  testFiles(`a temporary ${source} redirect fails the build`,
    { '_redirects': originalRedirects.replace(rule, `\n${source} ${target} 302\n`) },
    1, `_redirects sends ${source} to ${target} with 302`);
}

for (const source of ['/404.html', '/404/']) {
  const rule = `\n${source} /404 301\n`;
  assert.ok(originalRedirects.includes(rule), `fixture assumption broken: _redirects has no "${rule.trim()}" line`);
  testFiles(`dropping the ${source} redirect fails the build`,
    { '_redirects': originalRedirects.replace(rule, '\n') },
    1, `_redirects must send ${source} to /404 with a 301`);
  testFiles(`a temporary ${source} redirect fails the build`,
    { '_redirects': originalRedirects.replace(rule, `\n${source} /404 302\n`) },
    1, `_redirects must send ${source} to /404 with a 301`);
}

// --- /api/*: a 405 names the methods that work, and any origin may read the JSON.
testFiles('dropping Allow from /api/* fails the build',
  { '_headers': originalHeaders.replace('  Allow: GET, HEAD\n', '') },
  1, '"/api/*" rule does not set "Allow: GET, HEAD"');
for (const name of ['talks.json', 'health.json', 'openapi.json']) {
  const block = originalHeaders.match(new RegExp(`\\n/api/${name.replace('.', '\\.')}\\n(?:  .*\\n)+`))?.[0] ?? '';
  assert.ok(block.includes('  Access-Control-Allow-Origin: *\n'), `fixture assumption broken: _headers has no CORS rule for /api/${name}`);
  testFiles(`dropping CORS from /api/${name} fails the build`,
    { '_headers': originalHeaders.replace(block, block.replace('  Access-Control-Allow-Origin: *\n', '')) },
    1, `"/api/${name}" rule does not set "Access-Control-Allow-Origin: *"`);
}
testFiles('a new API file without a CORS rule fails the build',
  { 'api/venues.json': '{}' },
  1, '"/api/venues.json" rule does not set');

// --- /404 returns a 404, which only the Worker can do, so the path must be routed to it.
const originalWorkerSource = fs.readFileSync(path.join(repoRoot, 'src/worker.mts'), 'utf8');
assert.ok(originalWrangler.includes(', "/404"]'), 'fixture assumption broken: run_worker_first no longer ends with "/404"');
assert.ok(originalWorkerSource.includes("const NOT_FOUND_PATH = '/404';"), 'fixture assumption broken: src/worker.mts no longer declares NOT_FOUND_PATH as /404');

testFiles('/404 left off run_worker_first fails the build',
  { 'wrangler.jsonc': originalWrangler.replace(', "/404"]', ']') },
  1, 'run_worker_first does not route /404 to the Worker');

testFiles('a not-found path the Worker handles but nothing routes fails the build',
  { 'src/worker.mts': originalWorkerSource.replace("const NOT_FOUND_PATH = '/404';", "const NOT_FOUND_PATH = '/not-found';") },
  1, 'run_worker_first does not route /not-found to the Worker');

testFiles('a Worker that no longer names the not-found path fails the build',
  { 'src/worker.mts': originalWorkerSource.replace("const NOT_FOUND_PATH = '/404';", "const MISSING_PAGE = '/404';") },
  1, 'src/worker.mts does not declare NOT_FOUND_PATH');

// --- The Worker makes the nonce, so both pages must be routed to it.
for (const pathname of ['/', '/api/']) {
  assert.ok(originalWrangler.includes(`"${pathname}", `), `fixture assumption broken: run_worker_first no longer lists ${pathname}`);
  testFiles(`${pathname} left off run_worker_first fails the build`,
    { 'wrangler.jsonc': originalWrangler.replace(`"${pathname}", `, '') },
    1, `run_worker_first does not route ${pathname} to the Worker`);
}

// --- The description must fit in a search result.
const OG_DESCRIPTION = `<meta property="og:description" content="${META_DESCRIPTION}">`;
const TWITTER_DESCRIPTION = `<meta name="twitter:description" content="${META_DESCRIPTION}">`;
for (const tag of [OG_DESCRIPTION, TWITTER_DESCRIPTION]) {
  assert.ok(originalIndexHtml.includes(tag), `fixture assumption broken: index.html has no ${tag}`);
}
assert.ok((META_DESCRIPTION as string).length <= 160, 'fixture assumption broken: the real meta description is over 160 characters');

testFiles('a meta description longer than a search result shows fails the build',
  withDescription('Software engineer. '.repeat(9).trim()),
  1, 'index.html meta description is 170 characters');

testFiles('a meta description of exactly 160 characters passes',
  withDescription('x'.repeat(160)), 0);

testFiles('a meta description of 161 characters fails the build',
  withDescription('x'.repeat(161)),
  1, 'index.html meta description is 161 characters');

// /api/ is held to the same limit, in its three copies.
const API_DESCRIPTION = originalApiHtml.match(/<meta name="description" content="([^"]*)">/)?.[1] ?? '';
assert.strictEqual(originalApiHtml.split(`content="${API_DESCRIPTION}"`).length - 1, 3,
  'fixture assumption broken: api/index.html no longer writes its description in exactly three tags');
testFiles('an /api/ description of 161 characters fails the build',
  { 'api/index.html': originalApiHtml.replaceAll(API_DESCRIPTION, 'x'.repeat(161)) },
  1, 'api/index.html meta description is 161 characters');

testFiles('an /api/ description of exactly 160 characters passes',
  { 'api/index.html': originalApiHtml.replaceAll(API_DESCRIPTION, 'x'.repeat(160)) },
  0);

for (const [attribute, name] of [['property', 'og:description'], ['name', 'twitter:description']]) {
  testFiles(`an /api/ ${name} that drifts from its meta description fails the build`,
    { 'api/index.html': originalApiHtml.replace(`<meta ${attribute}="${name}" content="${API_DESCRIPTION}">`, `<meta ${attribute}="${name}" content="A JSON API.">`) },
    1, `api/index.html ${name} is not the meta description`);
}

testFiles('an indexed page with no meta description fails the build',
  { 'api/index.html': originalApiHtml.replace(`<meta name="description" content="${API_DESCRIPTION}">`, '') },
  1, 'api/index.html has 0 meta description elements');

testFiles('an og:description that drifts from the meta description fails the build',
  { 'index.html': originalIndexHtml.replace(OG_DESCRIPTION, '<meta property="og:description" content="Jared Burrows, software engineer.">') },
  1, 'index.html og:description is not the meta description');

testFiles('a twitter:description that drifts from the meta description fails the build',
  { 'index.html': originalIndexHtml.replace(TWITTER_DESCRIPTION, '<meta name="twitter:description" content="Jared Burrows, software engineer.">') },
  1, 'index.html twitter:description is not the meta description');

testFiles('a missing og:description fails the build',
  { 'index.html': originalIndexHtml.replace(OG_DESCRIPTION, '') },
  1, 'index.html has 0 og:description meta elements');

// --- The link-preview image matches its tags. A scraper trusts the declared size before it
// fetches the image.
const CARD_URL = 'https://jaredsburrows.com/static/image/social-card.jpg';
const PORTRAIT_URL = 'https://jaredsburrows.com/static/image/avatar-460.jpg';
for (const tag of [
  `<meta property="og:image" content="${CARD_URL}">`,
  '<meta property="og:image:width" content="1200">',
  '<meta property="og:image:height" content="630">',
  '<meta name="twitter:card" content="summary_large_image">',
  `<meta name="twitter:image" content="${CARD_URL}">`,
]) {
  assert.ok(originalIndexHtml.includes(tag), `fixture assumption broken: index.html has no ${tag}`);
  assert.ok(originalApiHtml.includes(tag), `fixture assumption broken: api/index.html has no ${tag}`);
}

testFiles('an og:image:width that is not the image\'s width fails the build',
  { 'index.html': originalIndexHtml.replace('<meta property="og:image:width" content="1200">', '<meta property="og:image:width" content="1024">') },
  1, 'index.html declares og:image as 1024×630, but static/image/social-card.jpg is 1200×630');

testFiles('an og:image:height that is not the image\'s height fails the build',
  { 'api/index.html': originalApiHtml.replace('<meta property="og:image:height" content="630">', '<meta property="og:image:height" content="600">') },
  1, 'api/index.html declares og:image as 1200×600, but static/image/social-card.jpg is 1200×630');

testFiles('an og:image with no declared size fails the build',
  { 'index.html': originalIndexHtml.replace('<meta property="og:image:width" content="1200">\n', '') },
  1, 'index.html declares og:image as undefined×630');

testFiles('a twitter:image that is not the og:image fails the build',
  { 'index.html': originalIndexHtml.replace(`<meta name="twitter:image" content="${CARD_URL}">`, `<meta name="twitter:image" content="${PORTRAIT_URL}">`) },
  1, 'index.html twitter:image is not its og:image');

// The large card would crop a square image.
testFiles('summary_large_image over a square image fails the build',
  {
    'index.html': originalIndexHtml
      .replaceAll(CARD_URL, PORTRAIT_URL)
      .replace('<meta property="og:image:width" content="1200">', '<meta property="og:image:width" content="460">')
      .replace('<meta property="og:image:height" content="630">', '<meta property="og:image:height" content="460">'),
  },
  1, 'index.html asks for summary_large_image, but static/image/avatar-460.jpg is 460×460');

testFiles('a square image under the summary card passes',
  {
    'index.html': originalIndexHtml
      .replaceAll(CARD_URL, PORTRAIT_URL)
      .replace('<meta property="og:image:width" content="1200">', '<meta property="og:image:width" content="460">')
      .replace('<meta property="og:image:height" content="630">', '<meta property="og:image:height" content="460">')
      .replace('<meta name="twitter:card" content="summary_large_image">', '<meta name="twitter:card" content="summary">'),
  },
  0);

testFiles('an og:image that is not an image fails the build',
  { 'index.html': originalIndexHtml.replaceAll(CARD_URL, 'https://jaredsburrows.com/robots.txt') },
  1, 'robots.txt is not a PNG or JPEG this check can measure');

// Not square, so that swapped width and height would show. Only the header is read.
const pngHeader = (width: number, height: number): Buffer => {
  const header = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(header);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
};
testFiles('a PNG og:image is measured width first',
  {
    'static/image/social-card.png': pngHeader(1200, 630),
    'index.html': originalIndexHtml.replaceAll(CARD_URL, CARD_URL.replace('.jpg', '.png')),
  },
  0);

testFiles('a PNG og:image of another size fails the build',
  {
    'static/image/social-card.png': pngHeader(1200, 600),
    'index.html': originalIndexHtml.replaceAll(CARD_URL, CARD_URL.replace('.jpg', '.png')),
  },
  1, 'static/image/social-card.png is 1200×600');

// The Worker source is broken too, to prove that the last check still runs.
testFiles('an og:image that names a directory fails the build without stopping it',
  {
    'index.html': originalIndexHtml.replaceAll(CARD_URL, 'https://jaredsburrows.com/api/'),
    'src/worker.mts': originalWorkerSource.replace("const NOT_FOUND_PATH = '/404';", "const MISSING_PAGE = '/404';"),
  },
  1, ['index.html og:image is https://jaredsburrows.com/api/, which is not a file', 'does not declare NOT_FOUND_PATH']);

testFiles('an og:image with a double-slash path to a missing file fails the build',
  { 'index.html': originalIndexHtml.replaceAll(CARD_URL, 'https://jaredsburrows.com//static/image/gone.jpg') },
  1, 'index.html og:image is https://jaredsburrows.com//static/image/gone.jpg, which is not a file');

testFiles('an og:image that escapes the site root fails the build',
  { 'index.html': originalIndexHtml.replaceAll(CARD_URL, 'https://jaredsburrows.com/%2e%2e%2fcard.jpg') },
  1, 'index.html og:image is https://jaredsburrows.com/%2e%2e%2fcard.jpg, which escapes the site root');

testFiles('an off-origin preview image on /api/ fails the build',
  { 'api/index.html': originalApiHtml.replaceAll(CARD_URL, 'https://example.com/card.jpg') },
  1, `api/index.html og:image is https://example.com/card.jpg, ${OFF_ORIGIN_IMAGE}`);

const ENCODED_CARD_URL = CARD_URL.replace('social-card', 'social%2Dcard');
testFiles('a percent-encoded og:image path is decoded and measured',
  { 'index.html': originalIndexHtml.replaceAll(CARD_URL, ENCODED_CARD_URL).replace('<meta property="og:image:width" content="1200">', '<meta property="og:image:width" content="99">') },
  1, 'index.html declares og:image as 99×630, but static/image/social-card.jpg is 1200×630');

testFiles('a percent-encoded og:image path with the right size passes',
  { 'index.html': originalIndexHtml.replaceAll(CARD_URL, ENCODED_CARD_URL) },
  0);

// These paths make the file system call throw, and not answer "no such file".
for (const [why, name] of [['a null byte', 'card.jpg%00'], ['an over-long file name', `${'x'.repeat(300)}.jpg`]] as const) {
  const url = `https://jaredsburrows.com/static/image/${name}`;
  testFiles(`an og:image path with ${why} is reported, not thrown`,
    {
      'index.html': originalIndexHtml.replaceAll(CARD_URL, url),
      'src/worker.mts': originalWorkerSource.replace("const NOT_FOUND_PATH = '/404';", "const MISSING_PAGE = '/404';"),
    },
    1, [`index.html og:image is ${url}, which could not be read`, 'does not declare NOT_FOUND_PATH']);
}

// Root can read any file, so this cannot be tested as root.
if (process.getuid?.() !== 0) {
  testFiles('an og:image that cannot be read is reported, not thrown',
    { [SOCIAL_CARD]: (file) => fs.chmodSync(file, 0) },
    1, `index.html og:image is ${CARD_URL}, which could not be read`);
}

// --- security.txt expires. One second on each side of every limit, with a fixed clock.
const SECURITY_TXT = '.well-known/security.txt';
const EXPIRES = '2030-06-30T12:00:00.000Z';
const securityTxt = (...expires: string[]) => ['Contact: mailto:security@example.com', ...expires, 'Preferred-Languages: en', ''].join('\n');
const beforeExpiry = (days: number, seconds = 0) => new Date(Date.parse(EXPIRES) - days * 86_400_000 - seconds * 1000).toISOString();
const WARNING = `::warning file=${SECURITY_TXT}::`;
/** @param expected 'silent', 'warning', or text the error must contain. */
const testExpiry = (name: string, content: string | null, now: string, expected: string) => {
  try {
    const result = runValidator({ [SECURITY_TXT]: content }, now);
    const warns = result.stdout.split('\n').some((line) => line.startsWith(WARNING));
    const output = `exit ${result.code}\n${result.stdout}\n${result.stderr}`;
    if (expected === 'silent' || expected === 'warning') {
      assert.strictEqual(result.code, 0, output);
      assert.strictEqual(warns, expected === 'warning', output);
    } else {
      assert.strictEqual(result.code, 1, output);
      assert.ok(result.stderr.includes(expected), output);
      assert.ok(!warns, output);
    }
    console.log(`ok - ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(`  ${(error as Error).message}`);
    failed += 1;
  }
};
for (const [when, now, expected] of [
  ['a second more than 366 days before', beforeExpiry(366, 1), 'more than 366 days away'],
  ['366 days before', beforeExpiry(366), 'silent'],
  ['a second more than 60 days before', beforeExpiry(60, 1), 'silent'],
  ['60 days before', beforeExpiry(60), 'warning'],
  ['15 days before', beforeExpiry(15), 'warning'],
  ['a second more than 14 days before', beforeExpiry(14, 1), 'warning'],
  ['14 days before', beforeExpiry(14), 'expires in 14 days'],
  ['a second before', beforeExpiry(0, 1), 'expires in 0 days'],
  ['at the moment of', beforeExpiry(0), 'expired on'],
  ['a day after', beforeExpiry(-1), 'expired on'],
]) {
  testExpiry(`security.txt ${when} its expiry: ${expected}`, securityTxt(`Expires: ${EXPIRES}`), now, expected);
}
const NOT_ONE = 'needs exactly one Expires line';
const NOT_A_DATE = 'is not an RFC 3339 date and time';
for (const [name, content, expected] of [
  ['missing', null, 'is missing'],
  ['without Expires', securityTxt(), NOT_ONE],
  ['with Expires only in a comment', securityTxt(`# Expires: ${EXPIRES}`), NOT_ONE],
  ['with Expires twice', securityTxt(`Expires: ${EXPIRES}`, `expires: ${EXPIRES}`), NOT_ONE],
  ['with an empty Expires', securityTxt('Expires:'), NOT_A_DATE],
  ['with a date and no time', securityTxt('Expires: 2030-06-30'), NOT_A_DATE],
  ['with a date in words', securityTxt('Expires: 30 June 2030'), NOT_A_DATE],
  ['with a month that does not exist', securityTxt('Expires: 2030-13-01T00:00:00Z'), NOT_A_DATE],
  ['with a day that does not exist', securityTxt('Expires: 2030-02-30T00:00:00Z'), NOT_A_DATE],
  ['with a lower-case name, an offset and CRLF', securityTxt('expires: 2030-06-30T14:00:00+02:00').replaceAll('\n', '\r\n'), 'silent'],
] as const) {
  testExpiry(`security.txt ${name}: ${expected}`, content, beforeExpiry(100), expected);
}
testExpiry('a mistyped year fails the build', securityTxt('Expires: 2099-06-30T12:00:00Z'), beforeExpiry(100), 'more than 366 days away');
testExpiry('an offset counts toward the expiry', securityTxt('Expires: 2030-06-30T14:00:00+02:00'), beforeExpiry(14), 'expires in 14 days');
testExpiry('a clock the validator cannot read fails the build', securityTxt(`Expires: ${EXPIRES}`), 'tomorrow', 'is not a time this can read');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);