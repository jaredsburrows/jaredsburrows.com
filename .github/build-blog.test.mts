// Tests for build-blog.mts. Each one writes posts into a scratch site, runs the
// real script on it, and reads what came out the way a browser or a feed reader
// would. The last group runs validate-site.ts over a copy of the whole site.
// Run: node --test .github/build-blog.test.mts

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const repo = path.join(import.meta.dirname, '..');
const sitemap = fs.readFileSync(path.join(repo, 'sitemap.xml'), 'utf8');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'build-blog-test-'));
after(() => fs.rmSync(scratch, { recursive: true }));

/** Post file name to its text. */
type Posts = Record<string, string>;

const post = (body: string, { title = 'A post', description = 'About it.', extra = '' } = {}): string =>
  `---\ntitle: ${title}\ndescription: ${description}\n${extra}---\n${body}\n`;

const setPosts = (site: string, posts: Posts): void => {
  fs.rmSync(path.join(site, 'posts'), { recursive: true, force: true });
  fs.mkdirSync(path.join(site, 'posts'));
  for (const [name, text] of Object.entries(posts)) fs.writeFileSync(path.join(site, 'posts', name), text);
};

const run = (script: string, site: string) => {
  const { status, stdout, stderr } = spawnSync('node', [path.join(import.meta.dirname, script), site], { encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const build = (site: string): void => {
  const { status, output } = run('build-blog.mts', site);
  assert.equal(status, 0, output);
};

/** An empty site with these posts. The sitemap is the real one without a blog. */
const siteWith = (posts: Posts): string => {
  const site = fs.mkdtempSync(path.join(scratch, 'site-'));
  fs.writeFileSync(path.join(site, 'sitemap.xml'), sitemap);
  setPosts(site, {});
  build(site);
  setPosts(site, posts);
  return site;
};
const built = (posts: Posts): string => {
  const site = siteWith(posts);
  build(site);
  return site;
};

const read = (site: string, name: string): string => fs.readFileSync(path.join(site, name), 'utf8');
const html = (site: string, name: string): Document => new JSDOM(read(site, name)).window.document;
/** Throws on markup that is not well formed. */
const xml = (site: string, name: string): Document => new JSDOM(read(site, name), { contentType: 'text/xml' }).window.document;
/** The nodes of the page's one JSON-LD block, by @type. */
const jsonLd = (page: Document): Record<string, any> => {
  const blocks = page.querySelectorAll('script[type="application/ld+json"]');
  assert.equal(blocks.length, 1);
  const data = JSON.parse(blocks[0].textContent ?? '');
  assert.equal(data['@context'], 'https://schema.org');
  return Object.fromEntries(data['@graph'].map((node: any) => [node['@type'], node]));
};
const crumbs = (page: Document) => jsonLd(page).BreadcrumbList.itemListElement
  .map(({ position, name, item }: any) => [position, name, item]);
const texts = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map((element) => element.textContent);
/** Every file under the site and its content. */
const snapshot = (site: string) => Object.fromEntries(fs.readdirSync(site, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name))
  .sort().map((file) => [path.relative(site, file), fs.readFileSync(file, 'utf8')]));

const URL_OF = (slug: string) => `https://jaredsburrows.com/blog/${slug}`;
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from([0, 0, 2, 128, 0, 0, 1, 224])]);

test('with no posts, nothing is written', () => {
  const site = siteWith({});
  const before = snapshot(site);
  build(site);
  assert.deepEqual(snapshot(site), before);
  assert.ok(!fs.existsSync(path.join(site, 'blog')));
  fs.rmdirSync(path.join(site, 'posts'));
  build(site);
});

test('a post becomes a page that names its canonical URL everywhere', () => {
  const site = built({ '2027-01-05-hello-world.md': post('Hi.', { title: 'Hello', description: 'First.', extra: 'updated: 2027-02-01\n' }) });
  const url = URL_OF('2027-01-05-hello-world');
  const page = html(site, 'blog/2027-01-05-hello-world.html');
  assert.equal(page.title, 'Hello | jaredsburrows.com');
  assert.equal(page.querySelector('link[rel=canonical]')?.getAttribute('href'), url);
  assert.equal(page.querySelector('meta[property="og:url"]')?.getAttribute('content'), url);
  assert.equal(page.querySelector('meta[property="og:type"]')?.getAttribute('content'), 'article');
  assert.equal(page.querySelector('link[type="application/atom+xml"]')?.getAttribute('href'), '/blog/feed.xml');
  assert.deepEqual(texts(page, 'article h1'), ['Hello']);
  assert.deepEqual([...page.querySelectorAll('article time')].map((time) => [time.getAttribute('datetime'), time.textContent]),
    [['2027-01-05', 'Jan 5, 2027'], ['2027-02-01', 'Feb 1, 2027']]);

  const data = jsonLd(page).BlogPosting;
  assert.equal(data.url, url);
  assert.equal(data.author['@id'], 'https://jaredsburrows.com/#person');
  const times = ['2027-01-05T12:00:00Z', '2027-02-01T12:00:00Z'];
  assert.deepEqual([data.datePublished, data.dateModified], times);
  assert.deepEqual(['published', 'modified'].map((name) => page.querySelector(`meta[property="article:${name}_time"]`)?.getAttribute('content')), times);
  assert.equal(data.image, undefined);
  assert.deepEqual([...page.querySelectorAll('footer a')].map((a) => [a.textContent, a.getAttribute('href')]),
    [['All posts', '/blog/'], ['Atom feed', '/blog/feed.xml']]);

  const entry = xml(site, 'blog/feed.xml').querySelector('entry') as Element;
  assert.equal(entry.querySelector('id')?.textContent, url);
  assert.equal(entry.querySelector('link')?.getAttribute('href'), url);
  assert.deepEqual(texts(xml(site, 'sitemap.xml'), 'loc').slice(-2), ['https://jaredsburrows.com/blog/', url]);
});

test('the index, feed and sitemap list posts newest first', () => {
  const site = built({
    '2026-12-31-b.md': post('B.'),
    '2027-01-02-c.md': post('C.'),
    '2026-01-01-a.md': post('A.', { extra: 'updated: 2027-03-04\n' }),
  });
  const slugs = ['2027-01-02-c', '2026-12-31-b', '2026-01-01-a'];
  const index = html(site, 'blog/index.html');
  assert.deepEqual([...index.querySelectorAll('nav a')].map((a) => a.getAttribute('href')), slugs.map((slug) => `/blog/${slug}`));
  const feed = xml(site, 'blog/feed.xml');
  assert.deepEqual(texts(feed, 'entry > id'), slugs.map(URL_OF));
  assert.equal(feed.querySelector('feed > updated')?.textContent, '2027-03-04T12:00:00Z');
  const entries = [...xml(site, 'sitemap.xml').querySelectorAll('url')].slice(-4);
  assert.deepEqual(entries.map((entry) => entry.querySelector('loc')?.textContent), ['https://jaredsburrows.com/blog/', ...slugs.map(URL_OF)]);
  assert.equal(entries[0].querySelector('lastmod')?.textContent, '2027-03-04T00:00:00+00:00');
});

test('the structured data of the list is the blog with the posts it shows', () => {
  const page = html(built({ '2026-12-31-b.md': post('B.', { title: 'B & C' }), '2027-01-02-c.md': post('C.', { title: 'C' }) }), 'blog/index.html');
  const { Blog: blog } = jsonLd(page);
  assert.equal(blog.name, page.querySelector('h1')?.textContent);
  assert.equal(blog.url, page.querySelector('link[rel=canonical]')?.getAttribute('href'));
  // The page does not show its description.
  assert.equal(blog.description, undefined);
  assert.ok(page.querySelector('meta[name=description]')?.getAttribute('content'));
  assert.equal(blog.author.name, 'Jared Burrows');
  assert.equal(blog.publisher['@id'], blog.author['@id']);
  assert.deepEqual(blog.blogPost.map((entry: any) => [entry.headline, entry.url, entry.datePublished]),
    [...page.querySelectorAll('nav a')].map((a) => [a.querySelector('.t')?.textContent,
      `https://jaredsburrows.com${a.getAttribute('href')}`, `${a.querySelector('time')?.getAttribute('datetime')}T12:00:00Z`]));
  for (const entry of blog.blogPost) assert.deepEqual(entry.author, { '@id': blog.author['@id'] });
});

test('breadcrumbs follow the links at the top of the page, and end at the page', () => {
  const site = built({ '2027-01-05-x.md': post('Hi.', { title: 'A <title> & more' }) });
  for (const [name, last] of [['blog/index.html', []], ['blog/2027-01-05-x.html', [['Blog', 'https://jaredsburrows.com/blog/']]]] as const) {
    const page = html(site, name);
    const links = [...page.querySelectorAll('.wrap > header a')].map((a) => [a.textContent, new URL(a.getAttribute('href') ?? '', 'https://jaredsburrows.com').href]);
    assert.deepEqual(links, [['Jared Burrows', 'https://jaredsburrows.com/'], ...last]);
    const here = [page.querySelector('h1')?.textContent, page.querySelector('link[rel=canonical]')?.getAttribute('href')];
    assert.deepEqual(crumbs(page), [...links, here].map((crumb, index) => [index + 1, ...crumb]));
  }
});

test('the homepage, the list and each post name one blog', () => {
  const site = fullSite();
  const { '@type': type, '@id': id, name, url } = jsonLd(html(site, 'blog/index.html')).Blog;
  assert.deepEqual(jsonLd(html(site, PAGE)).BlogPosting.isPartOf, { '@type': type, '@id': id, name, url });
  assert.deepEqual(jsonLd(html(site, 'index.html')).WebSite.hasPart, { '@type': type, '@id': id, name, url });
  assert.equal(jsonLd(html(site, PAGE)).BlogPosting['@id'], jsonLd(html(site, 'blog/index.html')).Blog.blogPost[0]['@id']);
});

test('building twice changes nothing, and removing posts removes what they made', () => {
  const site = siteWith({});
  const empty = read(site, 'sitemap.xml');
  setPosts(site, { '2027-01-01-one.md': post('1'), '2027-01-02-two.md': post('2') });
  build(site);
  const first = snapshot(site);
  build(site);
  assert.deepEqual(snapshot(site), first);

  fs.writeFileSync(path.join(site, 'blog/notes.txt'), 'not generated');
  setPosts(site, { '2027-01-01-one.md': post('1') });
  build(site);
  assert.deepEqual(fs.readdirSync(path.join(site, 'blog')).sort(), ['2027-01-01-one.html', 'feed.xml', 'index.html', 'notes.txt']);
  assert.ok(!read(site, 'sitemap.xml').includes('two'));

  setPosts(site, {});
  build(site);
  assert.deepEqual(fs.readdirSync(path.join(site, 'blog')), ['notes.txt']);
  assert.equal(read(site, 'sitemap.xml'), empty);
});

test('a title and description cannot break out of HTML, JSON-LD or XML', () => {
  const title = `</script><script>alert("1")</script> & <!-- it's --> $& ]]>`;
  const description = '"quoted" <b> & </title>';
  const site = built({ '2027-01-05-x.md': post('Hi.', { title, description }) });
  const page = html(site, 'blog/2027-01-05-x.html');
  assert.equal(page.title, title);
  assert.equal(page.querySelector('h1')?.textContent, title);
  assert.equal(page.querySelector('meta[name=description]')?.getAttribute('content'), description);
  const index = html(site, 'blog/index.html');
  for (const built of [page, index]) assert.equal(built.querySelectorAll('script').length, 1);
  assert.equal(jsonLd(page).BlogPosting.headline, title);
  assert.equal(crumbs(page).at(-1)[1], title);
  assert.equal(jsonLd(index).Blog.blogPost[0].headline, title);
  assert.equal(index.querySelector('nav .t')?.textContent, title);
  const entry = xml(site, 'blog/feed.xml').querySelector('entry') as Element;
  assert.equal(entry.querySelector('title')?.textContent, title);
  assert.equal(entry.querySelector('summary')?.textContent, description);
});

test('heading ids are readable and unique', () => {
  const site = built({ '2027-01-05-x.md': post("## Don't `List<T>` & *go*\n## Same\n## Same-2\n## Same\n## Café\n## हिन्दी\n## ???\n## Press **<kbd>Esc</kbd>** in [Vim](/v) &amp; it’s <b>done</b>") });
  assert.deepEqual([...html(site, 'blog/2027-01-05-x.html').querySelectorAll('h2')].map(({ id }) => id),
    ['dont-list-t-go', 'same', 'same-2', 'same-3', 'café', 'हिन्दी', 'section', 'press-esc-in-vim-its-done']);
});

test('code and tables scroll by themselves, reached from the keyboard', () => {
  const site = built({ '2027-01-05-x.md': post('```html\n<b class="x">&amp;</b>\n```\n\n|a|b|\n|--|-:|\n|`1`|2|') });
  const page = html(site, 'blog/2027-01-05-x.html');
  assert.equal(page.querySelector('pre code')?.textContent, '<b class="x">&amp;</b>\n');
  for (const selector of ['pre', '.table']) {
    assert.equal(page.querySelector(selector)?.getAttribute('tabindex'), '0');
    assert.ok(page.querySelector(selector)?.getAttribute('aria-label'));
  }
  assert.equal(page.querySelector('td.right')?.textContent, '2');
  assert.equal(page.querySelector('[align], [style]'), null);
});

test('the feed has the whole post, with absolute links', () => {
  const site = siteWith({ '2027-01-05-x.md': post('[a](/api/) [b](2026-01-01-y) [c](#d) [e](https://example.com/?f=1&g=2) [h](mailto:i@example.com)\n\n![j](/static/k.png)\n\n`href="/l"`') });
  fs.mkdirSync(path.join(site, 'static'));
  fs.writeFileSync(path.join(site, 'static/k.png'), PNG);
  build(site);
  const content = new JSDOM(xml(site, 'blog/feed.xml').querySelector('content')?.textContent ?? '').window.document;
  assert.deepEqual([...content.querySelectorAll('a')].map((a) => a.getAttribute('href')), [
    'https://jaredsburrows.com/api/', URL_OF('2026-01-01-y'), `${URL_OF('2027-01-05-x')}#d`,
    'https://example.com/?f=1&g=2', 'mailto:i@example.com']);
  assert.equal(content.querySelector('img')?.getAttribute('src'), 'https://jaredsburrows.com/static/k.png');
  assert.equal(content.querySelector('code')?.textContent, 'href="/l"');

  const image = html(site, 'blog/2027-01-05-x.html').querySelector('img');
  assert.deepEqual(['src', 'alt', 'width', 'height'].map((name) => image?.getAttribute(name)), ['/static/k.png', 'j', '640', '480']);
});

test('image alt and title are plain text', () => {
  const site = siteWith({ '2027-01-05-x.md': post('![Tom &amp; Jerry *bold* `<b>`](/k.png "A &amp; B")') });
  fs.writeFileSync(path.join(site, 'k.png'), PNG);
  build(site);
  const image = html(site, 'blog/2027-01-05-x.html').querySelector('img');
  assert.deepEqual(['alt', 'title', 'height'].map((name) => image?.getAttribute(name)), ['Tom & Jerry bold <b>', 'A & B', '480']);
});

test('the site name follows a title only while both fit in 60 characters', () => {
  const site = built({ '2027-01-05-x.md': post('X', { title: 'x'.repeat(40) }), '2027-01-05-y.md': post('Y', { title: 'y'.repeat(41) }) });
  assert.equal(html(site, 'blog/2027-01-05-x.html').title, `${'x'.repeat(40)} | jaredsburrows.com`);
  const page = html(site, 'blog/2027-01-05-y.html');
  assert.equal(page.title, 'y'.repeat(41));
  assert.equal(page.querySelector('meta[property="og:title"]')?.getAttribute('content'), page.title);
});

test('quotes inside a value are part of it', () => {
  const title = '"Android" vs "iOS"';
  assert.equal(html(built({ '2027-01-05-x.md': post('Hi.', { title }) }), 'blog/2027-01-05-x.html').querySelector('h1')?.textContent, title);
});

test('a byte order mark is ignored', () => {
  assert.equal(read(built({ '2027-01-05-x.md': `\uFEFF${post('Hi.')}` }), 'blog/2027-01-05-x.html'),
    read(built({ '2027-01-05-x.md': post('Hi.') }), 'blog/2027-01-05-x.html'));
});

test('a post written with CRLF line endings reads the same', () => {
  const text = post('## A\n\n```\nb\n```');
  const [lf, crlf] = [text, text.replaceAll('\n', '\r\n')].map((source) => snapshot(built({ '2027-01-05-x.md': source })));
  assert.equal(crlf['blog/2027-01-05-x.html'], lf['blog/2027-01-05-x.html']);
});

test('a description of exactly 160 characters is accepted', () => {
  built({ '2027-01-05-x.md': post('Hi.', { description: '😀'.repeat(160) }) });
});

const GOOD = '2027-01-05-x.md';
for (const [name, file, text, message] of [
  ['a name with no date', 'hello.md', post('Hi.'), 'must be YYYY-MM-DD-the-title.md'],
  ['a name with capitals', '2027-01-05-Hello.md', post('Hi.'), 'must be YYYY-MM-DD-the-title.md'],
  ['a file that is not Markdown', '2027-01-05-x.txt', post('Hi.'), 'must be YYYY-MM-DD-the-title.md'],
  ['a date that does not exist', '2027-02-30-x.md', post('Hi.'), '2027-02-30 is not a date'],
  ['no front matter', GOOD, 'Hi.\n', 'must start with a --- line'],
  ['no title', GOOD, '---\ndescription: d\n---\nHi.\n', 'has no title'],
  ['an empty description', GOOD, '---\ntitle: t\ndescription:\n---\nHi.\n', 'has no description'],
  ['an unknown field', GOOD, post('Hi.', { extra: 'tags: a\n' }), 'unknown front matter field "tags"'],
  ['a field set twice', GOOD, post('Hi.', { extra: 'title: b\n' }), 'sets title twice'],
  ['a line that is not a field', GOOD, post('Hi.', { extra: 'oops\n' }), '"oops" is not "name: value"'],
  ['a quoted value', GOOD, post('Hi.', { title: '"A"' }), 'remove the quotes'],
  ['a description over the limit', GOOD, post('Hi.', { description: 'd'.repeat(161) }), 'is 161 characters'],
  ['an updated date that is not one', GOOD, post('Hi.', { extra: 'updated: soon\n' }), 'not a YYYY-MM-DD date'],
  ['an updated date before the post', GOOD, post('Hi.', { extra: 'updated: 2027-01-04\n' }), "before the post's own date"],
  ['an h1', GOOD, post('# Hi'), 'has an h1'],
  ['an h1 as HTML', GOOD, post('<h1>Hi</h1>'), 'has an h1'],
  ['a skipped heading level', GOOD, post('## A\n#### B'), 'goes from h2 to h4'],
  ['a body that starts at h3', GOOD, post('### A'), 'goes from h1 to h3'],
  ['a form feed', GOOD, post('a\fb'), 'U+000C'],
  ['an escape in code', GOOD, post('```\n\x1b[0m\n```'), 'U+001B'],
  ['a vertical tab in the title', GOOD, post('Hi.', { title: 'a\vb' }), 'U+000B'],
  ['a control character in the description', GOOD, post('Hi.', { description: 'a\x01b' }), 'U+0001'],
  ['a link that is not a URL', GOOD, post('[a](http://[)'), 'is not a URL'],
  ['an image with no alt text', GOOD, post('![](/k.png)'), 'has no alt text'],
  ['no text', GOOD, post(''), 'has no text'],
  ['a missing image', GOOD, post('![a](/b.png)'), 'image /b.png does not exist'],
  ['an image on another site', GOOD, post('![a](https://example.com/b.png)'), 'is on another site'],
  ['an image it cannot measure', GOOD, post('![a](/sitemap.xml)'), 'is not a PNG or JPEG'],
]) {
  test(`${name} fails the build, names the post and writes nothing`, () => {
    const site = built({ '2026-01-01-old.md': post('Old.') });
    fs.writeFileSync(path.join(site, 'posts', file), text);
    fs.writeFileSync(path.join(site, 'k.png'), PNG);
    const before = snapshot(site);
    const { status, output } = run('build-blog.mts', site);
    assert.equal(status, 1);
    assert.ok(output.includes(`posts/${file}: `) && output.includes(message), output);
    assert.deepEqual(snapshot(site), before);
  });
}

// --- validate-site.ts over the real site with a blog in it.

const SLUG = '2027-01-05-x';
const PAGE = `blog/${SLUG}.html`;
// Untracked files too, so that this works before a commit.
const fullSite = (): string => {
  const site = fs.mkdtempSync(path.join(scratch, 'full-'));
  const { stdout } = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: repo, encoding: 'utf8' });
  for (const name of stdout.split('\0').filter((entry) => entry && !entry.startsWith('.github/'))) {
    if (fs.existsSync(path.join(repo, name))) fs.cpSync(path.join(repo, name), path.join(site, name));
  }
  setPosts(site, {
    [`${SLUG}.md`]: post(`## A\n\n[a](#a) [y](/blog/2027-01-04-y) [api](/api/)`, { title: 'X' }),
    '2027-01-04-y.md': post(`[x](${SLUG}#a)`, { title: 'Y' }),
  });
  build(site);
  return site;
};

test('the validator counts a description as it reads, not as it is escaped', () => {
  const site = fullSite();
  setPosts(site, { [`${SLUG}.md`]: post('Hi.', { description: '&"'.repeat(80) }) });
  build(site);
  const { status, output } = run('validate-site.ts', site);
  assert.equal(status, 0, output);
});

test('the validator accepts a generated blog', () => {
  const { status, output } = run('validate-site.ts', fullSite());
  assert.equal(status, 0, output);
});

for (const [name, file, from, to, message] of [
  ['a link to a missing post', PAGE, 'href="/blog/2027-01-04-y"', 'href="/blog/2027-01-04-z"', 'references missing file /blog/2027-01-04-z'],
  ['a link to a missing heading', PAGE, 'href="#a"', 'href="#b"', 'links to #b'],
  ['a link to a heading with a stray percent sign', PAGE, 'href="#a"', 'href="#100%"', 'links to #100%, and nothing'],
  ['a canonical with .html', PAGE, `rel="canonical" href="${URL_OF(SLUG)}`, `rel="canonical" href="${URL_OF(SLUG)}.html`, 'canonical is'],
  ['a second page with the same title', PAGE, '<title>X |', '<title>Y |', 'has the title of'],
  ['no title', PAGE, /<title>.*<\/title>/, '', 'has no title'],
  ['a long description', PAGE, 'name="description" content="', `name="description" content="${'d'.repeat(160)}`, 'meta description is'],
  ['an inline script', PAGE, '</body>', '<script>1</script></body>', 'is blocked in production'],
  ['a style attribute', PAGE, '<article ', '<article style="color:red" ', 'has a style attribute'],
  ['broken JSON-LD', PAGE, '"@context"', '@context"', 'is not valid JSON'],
  ['a page missing from the sitemap', 'sitemap.xml', URL_OF(SLUG), URL_OF('2027-01-05-gone'), `does not list ${URL_OF(SLUG)}`],
  ['a sitemap entry with no page', 'sitemap.xml', URL_OF(SLUG), URL_OF('2027-01-05-gone'), 'gone, which is not the canonical URL'],
  ['no redirect from /blog', '_redirects', '/blog /blog/ 301', '', 'has no rule for /blog '],
  ['a temporary redirect from /blog/index', '_redirects', '/blog/index /blog/ 301', '/blog/index /blog/ 302', 'must redirect there with a 301'],
  ["no redirect from a post's file name", '_redirects', '/blog/*.html /blog/:splat 301', '', "a post's .html"],
  ['posts without a charset', '_headers', '/blog/2*', '/blog/3*', '"/blog/2*" rule does not set'],
] as const) {
  test(`the validator rejects ${name}`, () => {
    const site = fullSite();
    const before = read(site, file);
    const changed = before.replace(from, () => to);
    assert.notEqual(changed, before);
    fs.writeFileSync(path.join(site, file), changed);
    const { status, output } = run('validate-site.ts', site);
    assert.equal(status, 1);
    assert.ok(output.includes(message), output);
  });
}
