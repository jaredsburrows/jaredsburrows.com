// Behavioral invariant: the talks are in the page before any script runs, and
// home.js turns the rows that are already there into an accordion.
//
// Until this file existed the list was built in the browser: index.html shipped
// an empty <div id="talks-list">, and a reader without JavaScript — or a
// crawler that runs none — was told the list was empty. The rows are markup
// now, and validate-site.ts holds that markup to static/js/talks.js byte for
// byte. What a byte comparison cannot say is whether the page WORKS, in either
// of the two states it has to work in, so this file reads the DOM instead:
//
// - Scripting off. jsdom parses <noscript> the way a browser with scripting
//   disabled does, so the page is mounted with no scripts at all and every
//   talk has to be readable there: its title, date, venue, abstract and links,
//   with nothing collapsed and nothing claiming to be expandable.
// - Scripting on. The real scripts run, and the rows have to behave as the
//   accordion always has — closed until asked, one open at a time, embeds
//   built once on first open — with talks.js no longer in the loop at all.
//
// The mount is its own, like the two beside it: each was hardened against a
// different list of defeats, and sharing one would put all of them in play.
//
// Run: npm ci && npm run build && node --test .github/talks-accordion.test.mts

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

// api/talks.json rather than talks.js: it is plain data, and validate-site.ts
// already fails the build if the two are not deep-equal. The page lists talks
// newest first; the stable sort keeps same-day talks in file order, as the
// validator's renderer does.
const talks: Talk[] = JSON.parse(read('api/talks.json')).talks;
const newestFirst = [...talks].sort((a, b) => b.date.localeCompare(a.date));
assert.ok(newestFirst.length > 0, 'api/talks.json lists no talks, so every test below would pass over nothing');

const expectedEmbeds = (talk: Talk) => [
  ...(talk.youtube ? [`${talk.title} (video)`] : []),
  ...(talk.speakerdeck ? [`${talk.title} (slides)`] : []),
];

// What a screen reader announces for a row, near enough: the text of its
// subtree in document order, minus anything aria-hidden, with runs of
// whitespace read as one space. jsdom computes no accessible names, and the
// two defects this stands in for are both visible at this level — the parts
// running together ("Nov 2017The Road to Single DexGDG SF Meetup+", which is
// what the script-built rows produced, having no whitespace between their
// spans) and the toggle glyph being read out as part of the name.
const spokenText = (node: Node): string => {
  if (node.nodeType === node.TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== node.ELEMENT_NODE) return '';
  if ((node as Element).getAttribute('aria-hidden') === 'true') return '';
  return [...node.childNodes].map(spokenText).join('');
};
const nameOf = (row: HTMLElement) => spokenText(row).replace(/\s+/g, ' ').trim();
// Derived here with Intl, the way the rows were formatted when a script built
// them, rather than with the validator's month table — so the two agree by
// being right, not by sharing a lookup.
const monthYear = new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const expectedName = (talk: Talk) => `${monthYear.format(new Date(talk.date))} ${talk.title} ${talk.where}`;

const itemsOf = (document: Document) => [...document.querySelectorAll<HTMLElement>('#talks-list .talk')];
const rowOf = (item: HTMLElement) => item.querySelector('.talk-row') as HTMLElement;
const panelOf = (item: HTMLElement) => item.querySelector('.talk-panel') as HTMLElement;
const embedTitles = (item: HTMLElement) => [...item.querySelectorAll('iframe')].map((frame) => frame.title);
const embedSources = (item: HTMLElement) => [...item.querySelectorAll('iframe')].map((frame) => frame.src);
// Two talks share a title, so titles alone cannot tell one row's players from
// another's; the ids in the frame URLs can.
const expectedSources = (talk: Talk) => [
  ...(talk.youtube ? [`https://www.youtube-nocookie.com/embed/${talk.youtube}`] : []),
  ...(talk.speakerdeck ? [`https://speakerdeck.com/player/${talk.speakerdeck}`] : []),
];

// Just enough CSS reading for the two states no script is there to assert:
// what one selector declares, outside every @media block or inside the
// narrow-screen one. A later rule for the same selector wins, as in a browser.
const NARROW = '(max-width: 560px)';
const declared = (css: string, selector: string, property: string, media?: string): string | undefined => {
  let value: string | undefined;
  const scope = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const mediaBlock = /@media\s*([^{]+?)\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g;
  const rules = media === undefined
    ? scope.replace(mediaBlock, '')
    : [...scope.matchAll(mediaBlock)].filter(([, query]) => query === media).map(([, , inner]) => inner).join('\n');
  for (const [, selectors, body] of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some((one) => one.trim() === selector)) continue;
    for (const declaration of body.split(';')) {
      const [name, ...rest] = declaration.split(':');
      if (name.trim() === property) value = rest.join(':').trim();
    }
  }
  return value;
};
const homeCss = read('static/css/home.css');

// --- Scripting off.
test('with scripting off, every talk is in the markup, newest first, and readable', () => {
  const { document } = new JSDOM(read('index.html'), { url: `${SITE_ORIGIN}/` }).window;
  const items = itemsOf(document);
  assert.equal(items.length, newestFirst.length, 'index.html does not carry one row per talk');

  items.forEach((item, index) => {
    const talk = newestFirst[index];
    const name = `talk ${index + 1} (${talk.title}, ${talk.date})`;
    assert.equal(item.querySelector('.tt')?.textContent, talk.title, `${name}: title`);
    assert.equal(item.querySelector('.vn')?.textContent, talk.where, `${name}: venue`);
    assert.equal(item.querySelector('time')?.getAttribute('datetime'), talk.date, `${name}: machine-readable date`);

    // The row is a heading and nothing else: a control here would be announced,
    // with no script to make it do anything.
    const heading = item.querySelector('h3');
    assert.ok(heading, `${name}: no h3, so the talk is missing from the page's outline`);
    assert.deepEqual([...heading.children], [rowOf(item)], `${name}: the heading holds something besides the row`);
    assert.equal(item.querySelector('button, [role], [tabindex]'), null, `${name}: the markup has a control that nothing operates`);

    const abstract = [...item.querySelectorAll('.talk-body > p:not(.talk-meta)')].map((p) => p.textContent);
    assert.deepEqual(abstract, talk.description ?? [], `${name}: abstract`);

    // The embeds are built by script, so without one the slides and the video
    // have to be ordinary links — which is what the <noscript> in each panel
    // holds, and why this document is parsed with scripting off.
    const links = [...item.querySelectorAll('.talk-body a')].map((a) => a.getAttribute('href') ?? '');
    for (const [what, value] of [['event link', talk.link], ['video', talk.youtube], ['slides', talk.speakerdeck]]) {
      if (value === undefined) continue;
      assert.ok(links.some((href) => href.includes(value)), `${name}: no link to its ${what}`);
    }

    // Nothing has collapsed the panel, so nothing may hide it from a keyboard
    // or a screen reader either, and the row must not announce a state that no
    // script is there to change.
    assert.equal(panelOf(item).hasAttribute('inert'), false, `${name}: panel is inert in the markup`);
    assert.equal(rowOf(item).hasAttribute('aria-expanded'), false, `${name}: row claims to be expandable in the markup`);
    assert.equal(rowOf(item).hasAttribute('aria-controls'), false, `${name}: row claims to control a panel in the markup`);
    assert.equal(nameOf(rowOf(item)), expectedName(talk), `${name}: accessible name`);
  });
});

test('with scripting off, every slides and video link says which talk it belongs to', () => {
  const { document } = new JSDOM(read('index.html'), { url: `${SITE_ORIGIN}/` }).window;
  const names: string[] = [];
  itemsOf(document).forEach((item, index) => {
    const talk = newestFirst[index];
    for (const link of item.querySelectorAll('noscript a')) {
      const visible = (link.textContent ?? '').replace('↗', '').trim();
      const name = link.getAttribute('aria-label') ?? '';
      // The visible word leads, so asking for the link by what it shows works.
      assert.equal(name, `${visible}: ${talk.title}, ${talk.where}`);
      names.push(name);
    }
  });
  assert.ok(names.length > 0, 'no slides or video links found, so nothing was checked');
  assert.equal(new Set(names).size, names.length, 'two links share an accessible name');
});

test('with scripting off, a stylesheet lays every panel open', () => {
  const { document } = new JSDOM(read('index.html'), { url: `${SITE_ORIGIN}/` }).window;
  // home.css collapses .talk-panel to 0fr and only a click handler opens it, so
  // without this override the abstracts are in the document and invisible.
  const overrides = [...document.querySelectorAll('head noscript style')].map((style) => style.textContent ?? '').join('\n');
  assert.equal(declared(overrides, '.talk-panel', 'grid-template-rows'), '1fr',
    'index.html has no <noscript><style> opening .talk-panel — without JavaScript every abstract stays collapsed');

  // The glyph promises a toggle nothing performs. Hiding it leaves its column
  // behind, gutter included, so the row's grid has to lose that track at both
  // widths home.css lays it out for.
  assert.equal(declared(overrides, '.talks .tg', 'display'), 'none', 'the toggle glyph is shown with scripting off');
  for (const media of [undefined, NARROW]) {
    const tracks = declared(homeCss, '.talk-row', 'grid-template-columns', media)?.split(/\s+/);
    assert.ok(tracks, `fixture assumption broken: home.css has no .talk-row columns for ${media ?? 'wide screens'}`);
    assert.equal(declared(overrides, '.talk-row', 'grid-template-columns', media), tracks.slice(0, -1).join(' '),
      `with scripting off, .talk-row keeps an empty column for the toggle glyph (${media ?? 'wide screens'})`);
  }
});

// Both hold with scripting on too, which is when they matter most: home.js can
// fail to load, and then no <noscript> override applies.
test('home.css alone makes an unwired row look inert and its panel reachable', () => {
  // Everything that says "you can click this" is keyed on the button, so the
  // span in the markup gets none of it.
  assert.equal(declared(homeCss, 'button.talk-row', 'cursor'), 'pointer');
  assert.equal(declared(homeCss, 'button.talk-row:hover', 'background'), 'var(--surface)');
  assert.equal(declared(homeCss, 'button.talk-row:active', 'background'), 'var(--surface-2)');
  assert.equal(declared(homeCss, '.talk-row', 'cursor'), undefined, 'a row that does nothing has a pointer cursor');
  for (const state of [':hover', ':active']) {
    assert.equal(declared(homeCss, `.talk-row${state}`, 'background'), undefined, `a row that does nothing reacts to ${state}`);
  }
  assert.equal(declared(homeCss, '.talk-panel:focus-within', 'grid-template-rows'), '1fr',
    'without home.js nothing makes the panels inert, so Tab reaches links inside a panel that stays collapsed');
});

test('home.css lays the talks open when home.js never makes the rows buttons', () => {
  const opener = declared(homeCss, '.talk:has(span.talk-row) .talk-panel', 'animation');
  assert.equal(opener, 'lay-open 0s 3s forwards', 'with scripting on and home.js missing, every abstract stays collapsed');
  assert.match(homeCss, /@keyframes lay-open \{\s*to \{\s*grid-template-rows: 1fr;/, 'the animation does not open the panel');
  assert.equal(declared(homeCss, 'span.talk-row .tg', 'animation'), 'drop-glyph 0s 3s forwards');
});

test('on a phone the focus ring of a link in a talk is not cut off', () => {
  // The ring reaches 4px out (2px wide, 2px off), and .talk-inner clips.
  assert.equal(declared(homeCss, 'a:focus-visible', 'outline-offset'), '2px');
  assert.equal(declared(homeCss, '.talk-inner', 'padding', NARROW), '0 4px');
  assert.equal(declared(homeCss, '.talk-inner', 'margin', NARROW), '0 -4px', 'the text would move');
});

// WCAG 2.5.8 asks for 24px. A link's text is 15px tall, or 17px with the
// padding every link has, so these add at least 7 or 9. That they do, and that
// nothing moves, was measured in a browser.
test('links that stand on their own have a hit area at least 24px tall', () => {
  for (const link of ['.meta a', '.talks-api a', 'footer a']) {
    assert.equal(declared(homeCss, link, 'position'), 'relative', `${link}: its hit area is placed against something else`);
    assert.equal(declared(homeCss, `${link}::after`, 'content'), "''", `${link}: no hit area`);
    assert.equal(declared(homeCss, `${link}::after`, 'position'), 'absolute', `${link}: the hit area takes up space`);
    assert.equal(declared(homeCss, `${link}::after`, 'inset'), '-4px 0', `${link}: the hit area is too short`);
  }
  assert.equal(declared(homeCss, '.talks-api a', 'white-space'), 'nowrap', 'a link split over two lines loses its hit area');
  assert.equal(declared(homeCss, '.talk-body .talk-meta a', 'padding-top'), '9px', 'the links in a talk are too short to tap');
});

// The underline is what marks a link inside a sentence, so it is held to the
// 3:1 WCAG asks of anything that carries meaning, against both page colors.
test('the link underline has at least 3:1 contrast in both themes', () => {
  const pair = (token: string): string[] =>
    [...(homeCss.match(new RegExp(`--${token}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\)`)) ?? [])].slice(1);
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const underline = pair('link-underline');
  const background = pair('bg');
  assert.equal(underline.length, 2);
  assert.equal(background.length, 2);
  underline.forEach((color, theme) => {
    const [dark, light] = [luminance(color), luminance(background[theme])].sort((a, b) => a - b);
    const ratio = (light + 0.05) / (dark + 0.05);
    assert.ok(ratio >= 3, `${color} on ${background[theme]} is ${ratio.toFixed(2)}:1`);
  });
});

test('the code sample on /api/ can be scrolled from the keyboard and says what it is', () => {
  const { document } = new JSDOM(read('api/index.html'), { url: `${SITE_ORIGIN}/api/` }).window;
  const samples = [...document.querySelectorAll('pre')];
  assert.ok(samples.length > 0, 'fixture assumption broken: /api/ has no code sample');
  for (const sample of samples) {
    assert.equal(sample.tabIndex, 0);
    assert.equal(sample.getAttribute('role'), 'region');
    assert.ok(sample.getAttribute('aria-label'), 'a region with no name is not announced');
  }
});

// --- Scripting on: index.html parsed at the site origin, its own deferred
// scripts served from the working tree and run in order, everything
// third-party answered with an empty 200. Offline and deterministic.
/** @param edit Applied to index.html first, for a state the page can be in when home.js runs. */
const mount = async ({ missing = [], edit = (html) => html }: { missing?: string[]; edit?: (html: string) => string } = {}) => {
  const served: string[] = [];
  const intercept = requestInterceptor((request) => {
    if (request.url.startsWith(`${SITE_ORIGIN}/`)) {
      const { pathname } = new URL(request.url);
      if (missing.includes(pathname)) return new Response('', { status: 404 });
      let body = null;
      try {
        body = fs.readFileSync(path.join(root, pathname.replace(/^\/+/, '')));
      } catch {
        body = null;
      }
      if (body !== null) {
        served.push(pathname);
        return new Response(body, {
          headers: { 'Content-Type': pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' },
        });
      }
    }
    return new Response('', { headers: { 'Content-Type': 'text/plain' } });
  });

  const failures: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => failures.push(error.message));

  const dom = new JSDOM(edit(read('index.html')), {
    url: `${SITE_ORIGIN}/`,
    runScripts: 'dangerously',
    resources: { interceptors: [intercept] },
    virtualConsole,
  });
  await new Promise((resolve) => dom.window.addEventListener('load', resolve, { once: true }));
  return { window: dom.window, document: dom.window.document, served, failures };
};

test('home.js leaves the rows in place and starts every one collapsed', async () => {
  const page = await mount();
  assert.deepEqual(page.failures, [], 'jsdom reported page errors');
  assert.ok(page.served.includes('/static/js/home.js'), 'home.js was never fetched by the page');

  const items = itemsOf(page.document);
  assert.equal(items.length, newestFirst.length, 'home.js changed how many talk rows the page has');
  items.forEach((item, index) => {
    assert.equal(item.querySelector('.tt')?.textContent, newestFirst[index].title, 'home.js reordered or rewrote the rows');
    const row = rowOf(item);
    assert.equal(row.tagName, 'BUTTON', 'home.js left the row a plain heading, so nothing can open it');
    assert.equal((row as HTMLButtonElement).type, 'button');
    assert.equal(row.parentElement?.tagName, 'H3', 'the button is not inside its heading');
    assert.equal(item.querySelectorAll('.talk-row').length, 1, 'home.js added a button beside the row instead of replacing it');
    assert.equal(item.querySelector('time')?.getAttribute('datetime'), newestFirst[index].date);
    assert.equal(rowOf(item).getAttribute('aria-expanded'), 'false');
    assert.equal(panelOf(item).inert, true, 'a collapsed panel is still reachable by keyboard and screen reader');
    assert.equal(item.classList.contains('open'), false);
  });
  // Lazy on purpose: three YouTube and Speaker Deck players on page load is
  // the cost the accordion exists to avoid.
  assert.equal(page.document.querySelectorAll('#talks-list iframe').length, 0, 'an embed was built before any row was opened');
});

test('opening a row expands it and builds its embeds, once', async () => {
  const page = await mount();
  const items = itemsOf(page.document);
  items.forEach((item, index) => {
    const talk = newestFirst[index];
    const row = rowOf(item);
    row.click();
    assert.equal(item.classList.contains('open'), true);
    assert.equal(row.getAttribute('aria-expanded'), 'true');
    assert.equal(panelOf(item).inert, false, 'an open panel is inert, so its links and players cannot be reached');
    assert.equal(row.querySelector('.tg')?.textContent, '−');
    assert.deepEqual(embedTitles(item), expectedEmbeds(talk), `${talk.title} (${talk.date}) did not get its own embeds`);
    assert.deepEqual(embedSources(item), expectedSources(talk), `${talk.title} (${talk.date}) plays another talk's slides or video`);

    // Close and reopen: the players are kept, not rebuilt beside themselves.
    row.click();
    assert.equal(item.classList.contains('open'), false);
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    assert.equal(panelOf(item).inert, true);
    assert.equal(row.querySelector('.tg')?.textContent, '+');
    row.click();
    assert.deepEqual(embedTitles(item), expectedEmbeds(talk), 'reopening a row built its embeds a second time');
    row.click();
  });
});

test('opening one row closes the row that was open', async () => {
  const page = await mount();
  const items = itemsOf(page.document);
  assert.ok(items.length >= 2, 'fewer than two talks, so one-at-a-time cannot be observed');
  const [first, second] = items;

  rowOf(first).click();
  rowOf(second).click();

  assert.equal(second.classList.contains('open'), true);
  assert.equal(first.classList.contains('open'), false, 'two rows are open at once');
  assert.equal(rowOf(first).getAttribute('aria-expanded'), 'false');
  assert.equal(panelOf(first).inert, true);
  assert.equal(rowOf(first).querySelector('.tg')?.textContent, '+');
});

test('without home.js the rows stay plain headings and the panels stay reachable', async () => {
  const page = await mount({ missing: ['/static/js/home.js'] });
  const items = itemsOf(page.document);
  assert.equal(items.length, newestFirst.length);
  for (const item of items) {
    assert.equal(item.querySelector('button'), null, 'a row nothing wired is a button');
    assert.equal(panelOf(item).hasAttribute('inert'), false);
  }
});

// B33, D21: a slow connection can deliver home.js after home.css has laid the
// talks open. jsdom runs no animations, so the state the fallback leaves is set
// with a style here; that it is the state was checked in real browsers.
const assertOpen = (item: HTMLElement, open: boolean) => {
  assert.equal(item.classList.contains('open'), open);
  assert.equal(rowOf(item).getAttribute('aria-expanded'), String(open));
  assert.equal(panelOf(item).inert, !open);
  assert.equal(rowOf(item).querySelector('.tg')?.textContent, open ? '−' : '+');
  assert.equal(rowOf(item).tagName, 'BUTTON');
};

test('a late home.js leaves the talks it finds laid open, open', async () => {
  const page = await mount({ edit: (html) => html.replace('</head>', '<style>span.talk-row .tg { visibility: hidden; }</style></head>') });
  const items = itemsOf(page.document);
  for (const item of items) assertOpen(item, true);
  assert.equal(page.document.querySelectorAll('#talks-list iframe').length, 0, 'an embed was built without anyone asking for it');

  // From here on it is the ordinary accordion.
  const [first, second] = items;
  rowOf(first).click();
  assertOpen(first, false);
  assertOpen(second, true);
  rowOf(first).click();
  assertOpen(first, true);
  assertOpen(second, false);
  assert.deepEqual(embedTitles(first), expectedEmbeds(newestFirst[0]));
  assert.deepEqual(embedTitles(second), []);
});

test('home.js does not close a panel that holds the focus', async () => {
  const page = await mount({
    edit: (html) => html.replace('</body>', "<script>document.querySelectorAll('.talk-body a')[1].focus();</script></body>"),
  });
  const [first, second] = itemsOf(page.document);
  assertOpen(first, false);
  assertOpen(second, true);
  assert.ok(second.contains(page.document.activeElement), 'the focused link lost the focus');
  assert.equal(page.document.querySelectorAll('#talks-list iframe').length, 0);
});

// --- What a screen reader is told about a row.
test('each row is named by its date, title and venue as separate words, without the toggle glyph', async () => {
  const page = await mount();
  itemsOf(page.document).forEach((item, index) => {
    const row = rowOf(item);
    assert.equal(nameOf(row), expectedName(newestFirst[index]));
    // aria-expanded already says open or closed; the glyph saying it again, as
    // "plus" or "minus" on the end of the name, is noise in both states.
    row.click();
    assert.equal(nameOf(row), expectedName(newestFirst[index]), 'the name changed when the row was opened');
  });
});

test('each row points at the panel it expands', async () => {
  const page = await mount();
  const items = itemsOf(page.document);
  const ids = items.map((item) => rowOf(item).getAttribute('aria-controls'));
  items.forEach((item, index) => {
    const id = ids[index];
    assert.ok(id, `row ${index + 1} has no aria-controls`);
    assert.equal(page.document.getElementById(id), panelOf(item), `row ${index + 1} points at something other than its own panel`);
  });
  assert.equal(new Set(ids).size, ids.length, 'two rows control the same id');
});

// The rows used to be built FROM window.TALKS, so a talks.js that failed to
// load left the section empty. Everything the accordion needs is in the markup
// now, and a stale or missing talks.js — it is cached for an hour while the
// HTML revalidates on every view — can no longer change what a reader sees.
test('the accordion does not depend on talks.js', async () => {
  const page = await mount({ missing: ['/static/js/talks.js'] });
  assert.equal(page.window.TALKS, undefined, 'fixture assumption broken: talks.js still loaded');
  // jsdom reports the 404 this test asked for; anything else is home.js.
  const unexpected = page.failures.filter((message) => !message.includes('/static/js/talks.js'));
  assert.deepEqual(unexpected, [], 'home.js threw without talks.js');

  const items = itemsOf(page.document);
  assert.equal(items.length, newestFirst.length);
  items.forEach((item, index) => {
    rowOf(item).click();
    assert.deepEqual(embedTitles(item), expectedEmbeds(newestFirst[index]));
  });
});
