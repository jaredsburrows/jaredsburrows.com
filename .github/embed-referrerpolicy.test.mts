// Checks that every cross-origin iframe on the homepage sets its own
// referrerpolicy. Without a referer, YouTube fails with Error 153. Loads the
// page in jsdom and opens each talk, because the iframes are built by home.js.
//
// Run: npm ci && node --test .github/embed-referrerpolicy.test.mts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// jsdom is CommonJS and exposes no ESM named exports.
import jsdom from 'jsdom';

const { JSDOM, VirtualConsole, requestInterceptor } = jsdom;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @param name Path relative to the repo root. */
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');

const SITE_ORIGIN = 'https://jaredsburrows.com';

// Values that still send YouTube a referer without leaking the full URL.
// Compared without trimming, because the HTML parser treats a padded value as
// invalid.
const ALLOWED_REFERRER_POLICIES = ['strict-origin-when-cross-origin', 'strict-origin'];

const CONTENT_TYPES = new Map([
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.css', 'text/css'],
  ['.html', 'text/html'],
  ['.json', 'application/json'],
]);

// Read from _headers, so a new embed provider is covered too.
const cspFrameSources = () => {
  const csp = read('_headers').match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  assert.ok(csp, '_headers: Content-Security-Policy line not found');
  const frameSrc = csp[1].split(';').map((part) => part.trim().split(/\s+/))
    .find(([name]) => name === 'frame-src');
  assert.ok(frameSrc, '_headers: the CSP has no frame-src directive');
  return frameSrc.slice(1);
};

// CSP host matching for what frame-src uses here: an exact origin, or a leading
// `*.`, which does not match the bare domain.
/** @param sources The values after the directive name. */
const allowedBy = (origin: string, sources: string[]) => sources.some((source) =>
  source === origin
  || (source.startsWith('https://*.') && origin.startsWith('https://')
      && origin.slice('https://'.length).endsWith(`.${source.slice('https://*.'.length)}`)));

// Loads index.html with its scripts served from disk. Other origins get an
// empty 200, so the test needs no network.
const mount = async () => {
  /** Same-origin paths the page asked for. */
  const served: string[] = [];
  const intercept = requestInterceptor((request) => {
    if (request.url.startsWith(`${SITE_ORIGIN}/`)) {
      const { pathname } = new URL(request.url);
      const file = path.join(root, pathname.replace(/^\/+/, ''));
      let body = null;
      try {
        body = fs.readFileSync(file);
      } catch {
        body = null;
      }
      if (body !== null) {
        served.push(pathname);
        return new Response(body, {
          headers: { 'Content-Type': CONTENT_TYPES.get(path.extname(file)) ?? 'application/octet-stream' },
        });
      }
    }
    return new Response('', { headers: { 'Content-Type': 'text/plain' } });
  });

  const failures: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => failures.push(error.message));

  const dom = new JSDOM(read('index.html'), {
    url: `${SITE_ORIGIN}/`,
    runScripts: 'dangerously',
    resources: { interceptors: [intercept] },
    virtualConsole,
    beforeParse(window) {
      // jsdom does not reflect referrerPolicy, so setting the property would
      // add no attribute. Browsers reflect it.
      const proto = window.HTMLIFrameElement.prototype;
      if (!('referrerPolicy' in proto)) {
        Object.defineProperty(proto, 'referrerPolicy', {
          configurable: true,
          enumerable: true,
          get() { return this.getAttribute('referrerpolicy') ?? ''; },
          set(value) { this.setAttribute('referrerpolicy', value); },
        });
      }
    },
  });

  await new Promise((resolve) => dom.window.addEventListener('load', resolve, { once: true }));

  // The embeds are built when a talk is first opened, so open every one.
  const rows = [...(dom.window.document.querySelectorAll('.talk-row') as NodeListOf<HTMLElement>)];
  for (const row of rows) row.click();

  return { window: dom.window, document: dom.window.document, rows, served, failures };
};

const page = await mount();

const iframes = () => [...page.document.querySelectorAll('iframe')]
  // Only shown without JavaScript.
  .filter((frame) => !frame.closest('noscript'));

// Links and images can leak the URL too, not only iframes.
const referrerPolicyCarriers = () => [...page.document.querySelectorAll('[referrerpolicy]')]
  .filter((node) => !node.closest('noscript'));

const crossOriginIframes = () => iframes().flatMap((frame) => {
  const src = frame.getAttribute('src') ?? '';
  let origin;
  try {
    origin = new URL(src, `${SITE_ORIGIN}/`).origin;
  } catch {
    // Not a URL, so not cross-origin.
    return [];
  }
  return origin === SITE_ORIGIN ? [] : [{ frame, src, origin }];
});

// The tests below would pass on an empty page, so check that it ran.
test('the homepage mounts: its own scripts run and every talk has a row', () => {
  assert.deepEqual(page.failures, [], 'jsdom reported page errors');
  for (const script of ['/static/js/talks.js', '/static/js/home.js']) {
    assert.ok(page.served.includes(script), `${script} was never fetched by the page`);
  }
  const talks = page.window.TALKS;
  assert.ok(Array.isArray(talks) && talks.length > 0, 'talks.js defined no window.TALKS');
  assert.equal(page.rows.length, talks.length, 'index.html has a different number of talk rows than talks.js has talks');
});

test('expanding the accordion mounts an embed for every talk that has one', () => {
  const sources = crossOriginIframes().map(({ src }) => src);
  const expected = (page.window.TALKS ?? []).flatMap((talk) =>
    [talk.youtube, talk.speakerdeck].filter((id) => id !== undefined)
      .map((id) => [talk.title, id] as [string, string]));
  assert.ok(expected.length > 0, 'no talk in talks.js has a video or slide deck to embed');
  for (const [title, id] of expected) {
    assert.ok(sources.some((src) => src.includes(id)),
      `no cross-origin iframe carries ${id} (${title}) — the embeds did not mount, so this file proves nothing`);
  }
});

test('every cross-origin iframe in the mounted page carries a referrerpolicy', () => {
  const frames = crossOriginIframes();
  assert.ok(frames.length > 0, 'the mounted page has no cross-origin iframes to check');
  for (const { frame, src } of frames) {
    assert.ok(frame.getAttribute('referrerpolicy') !== null,
      `iframe ${src} has no referrerpolicy attribute — it inherits the document policy, and a same-origin one strips the referer cross-origin (YouTube Error 153)`);
  }
});

// Chrome warns when a frame has both `allow` and `allowfullscreen`.
test('every embed grants fullscreen through allow alone', () => {
  for (const { frame, src } of crossOriginIframes()) {
    assert.ok((frame.getAttribute('allow') ?? '').split(';').some((feature) => feature.trim() === 'fullscreen'),
      `iframe ${src} does not allow fullscreen`);
    assert.equal(frame.hasAttribute('allowfullscreen'), false, `iframe ${src} also sets allowfullscreen`);
  }
});

test('every element in the mounted page that sets a referrerpolicy sets an allowed one', () => {
  const carriers = referrerPolicyCarriers();
  assert.ok(carriers.length > 0, 'the mounted page sets referrerpolicy on nothing at all');
  for (const node of carriers) {
    const policy = node.getAttribute('referrerpolicy') as string;
    const where = `<${node.localName}${node.getAttribute('src') || node.getAttribute('href') ? ` ${node.getAttribute('src') ?? node.getAttribute('href')}` : ''}>`;
    assert.ok(ALLOWED_REFERRER_POLICIES.includes(policy.toLowerCase()),
      `${where} has referrerpolicy '${policy}' — only ${ALLOWED_REFERRER_POLICIES.join(' or ')} may be used (weaker values leak more than the origin; no-referrer/same-origin bring back Error 153 on the embeds, and a padded or misspelled value is the invalid-value default, i.e. no attribute at all)`);
  }
});

test('every cross-origin iframe the page mounts is allowed by the production frame-src', () => {
  const sources = cspFrameSources();
  for (const { src, origin } of crossOriginIframes()) {
    assert.ok(allowedBy(origin, sources),
      `iframe ${src} is framed from ${origin}, which the _headers CSP frame-src does not allow [${sources.join(' ')}] — in production the frame is blocked`);
  }
});
