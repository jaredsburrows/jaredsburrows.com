// Builds the blog: posts/YYYY-MM-DD-the-title.md becomes blog/<same name>.html,
// plus blog/index.html, blog/feed.xml and the /blog/ entries of sitemap.xml.
// The output is committed, because Cloudflare serves this directory as-is.
//
// Every post is read and checked before anything is written, so a bad one
// leaves the last good output in place. Nothing in the output depends on when
// the build ran: CI rebuilds and fails on any difference.
//
// Usage: npm run build, or node .github/build-blog.mts [site root]

import fs from 'node:fs';
import path from 'node:path';
import { Marked, Renderer, TextRenderer } from 'marked';
import { imageSize } from './image-size.mts';

interface Post {
  slug: string;
  url: string;
  title: string;
  description: string;
  date: string;
  updated: string;
  html: string;
  feedHtml: string;
}

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..'));
const SITE = 'https://jaredsburrows.com';
const BLOG = `${SITE}/blog/`;
const FEED = `${BLOG}feed.xml`;
const BLOG_TITLE = 'Blog — jaredsburrows.com';
const BLOG_DESCRIPTION = 'Posts by Jared Burrows about Android, Kotlin, and building software.';
// The same limit validate-site.ts holds every page to.
const DESCRIPTION_LIMIT = 160;

/** For HTML and XML, in text and in quoted attributes. */
const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const isDate = (text: string): boolean => {
  const time = Date.parse(`${text}T00:00:00Z`);
  // Date.parse reads February 30 as March 2, so the day is read back.
  return /^\d{4}-\d\d-\d\d$/.test(text) && !Number.isNaN(time) && new Date(time).toISOString().startsWith(text);
};

// Noon, because midnight UTC is still the day before in the United States.
const noon = (date: string): string => `${date}T12:00:00Z`;

const timeElement = (date: string, attributes = ''): string => {
  const text = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
  return `<time${attributes} datetime="${date}">${text}</time>`;
};

/** The fields between the two --- lines, and the Markdown under them. */
const parseFrontMatter = (source: string): { fields: Map<string, string>, markdown: string } => {
  const [, block, markdown] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')) ?? [];
  if (block === undefined) throw new Error('must start with a --- line, the fields, and another --- line');
  const fields = new Map<string, string>();
  for (const line of block.split('\n')) {
    const [, name, value] = /^(\w+):\s*(.*?)\s*$/.exec(line) ?? [];
    if (name === undefined) throw new Error(`front matter line ${JSON.stringify(line)} is not "name: value"`);
    if (!['title', 'description', 'updated'].includes(name)) throw new Error(`unknown front matter field "${name}"`);
    if (fields.has(name)) throw new Error(`front matter sets ${name} twice`);
    // This is not YAML: quotes would show up on the page.
    if (/^(["'])(?:(?!\1).)*\1$/.test(value)) throw new Error(`${name} is taken as written, so remove the quotes around it`);
    fields.set(name, value);
  }
  for (const name of ['title', 'description']) {
    if (!fields.get(name)) throw new Error(`front matter has no ${name}`);
  }
  return { fields, markdown };
};

/** The words of a heading, for its id: no formatting, and no HTML tags. */
const headingText = Object.assign(new TextRenderer(), { html: () => '' });

const renderMarkdown = (markdown: string, pageUrl: string): string => {
  const ids = new Set<string>();
  const scroller = (label: string) => `tabindex="0" role="group" aria-label="${label}"`;
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        const base = this.parser.parseInline(tokens, headingText).replace(/&#39;|['’]/g, '').replace(/&[^;\s]+;/g, ' ').toLowerCase()
          .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'section';
        let id = base;
        for (let n = 2; ids.has(id); n += 1) id = `${base}-${n}`;
        ids.add(id);
        return `<h${depth} id="${id}">${html}</h${depth}>\n`;
      },
      // Both can be wider than a phone, so each scrolls by itself, and takes
      // focus so that the keyboard can scroll it.
      code({ text }) {
        return `<pre ${scroller('Code sample')}><code>${escape(text)}\n</code></pre>\n`;
      },
      table(token) {
        const row = (cells: typeof token.header) => `<tr>${cells.map((cell) => this.tablecell(cell)).join('')}</tr>\n`;
        return `<div class="table" ${scroller('Table')}><table>\n<thead>\n${row(token.header)}</thead>\n`
          + `<tbody>\n${token.rows.map(row).join('')}</tbody>\n</table></div>\n`;
      },
      // marked writes align="", which HTML dropped, and the CSP blocks style="".
      tablecell({ tokens, header, align }) {
        const name = header ? 'th' : 'td';
        return `<${name}${align ? ` class="${align}"` : ''}>${this.parser.parseInline(tokens)}</${name}>`;
      },
      image(token) {
        const { href } = token;
        const url = URL.parse(href, pageUrl);
        if (url?.origin !== SITE) throw new Error(`image ${href} is on another site, which the CSP blocks — add the file to static/image/`);
        const file = path.join(root, decodeURIComponent(url.pathname));
        if (!fs.existsSync(file)) throw new Error(`image ${href} does not exist`);
        const size = imageSize(file);
        if (!size) throw new Error(`image ${href} is not a PNG or JPEG`);
        const img = Renderer.prototype.image.call(this, token);
        if (/ alt="\s*"/.test(img)) throw new Error(`image ${href} has no alt text`);
        return img.replace(/>$/, ` width="${size.width}" height="${size.height}">`);
      },
    },
  });
  return (marked.parse(markdown, { async: false })).trim();
};

/** The post for a feed reader, which has no page to resolve a link against. */
const withAbsoluteUrls = (html: string, pageUrl: string): string =>
  // marked escapes quotes in text, so only real attributes match.
  html.replace(/\b(href|src)="([^"]*)"/g, (_, name, value) => {
    const target = URL.parse(value, pageUrl);
    if (!target) throw new Error(`${value} is not a URL`);
    return `${name}="${target.href}"`;
  });

const readPost = (name: string): Post => {
  const [, slug, date] = /^((\d{4}-\d\d-\d\d)-[a-z0-9]+(?:-[a-z0-9]+)*)\.md$/.exec(name) ?? [];
  if (slug === undefined) throw new Error('the name must be YYYY-MM-DD-the-title.md, in lowercase letters, digits and hyphens');
  if (!isDate(date)) throw new Error(`${date} is not a date`);
  const { fields, markdown } = parseFrontMatter(fs.readFileSync(path.join(root, 'posts', name), 'utf8'));
  const [title, description, updated = date] = ['title', 'description', 'updated'].map((field) => fields.get(field)) as [string, string, string?];
  const { length } = [...description];
  if (length > DESCRIPTION_LIMIT) throw new Error(`the description is ${length} characters, and a search result shows ${DESCRIPTION_LIMIT}`);
  if (!isDate(updated)) throw new Error(`updated is ${JSON.stringify(updated)}, which is not a YYYY-MM-DD date`);
  if (updated < date) throw new Error(`updated is ${updated}, before the post's own date`);
  const url = `${BLOG}${slug}`;
  const html = renderMarkdown(markdown, url);
  if (html === '') throw new Error('has no text');
  if (/<h1\b/i.test(html)) throw new Error('has an h1 in the body — the title is the h1, so start at ##');
  let level = 1;
  for (const [, next] of html.matchAll(/<h([2-6])\b/gi)) {
    if (Number(next) > level + 1) throw new Error(`goes from h${level} to h${next}, which skips a heading level`);
    level = Number(next);
  }
  // XML has no way to write these, not even escaped.
  const [forbidden] = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.exec(title + description + html) ?? [];
  if (forbidden !== undefined) {
    throw new Error(`has the character U+${forbidden.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}, which the feed cannot contain`);
  }
  return { slug, url, title, description, date, updated, html, feedHtml: withAbsoluteUrls(html, url) };
};

/** A whole page. The head follows api/index.html. */
const page = ({ title, description, url, type, head = '', trail = '', foot = '', main }: {
  title: string, description: string, url: string, type: string, head?: string, trail?: string, foot?: string, main: string,
}): string => {
  const [t, d] = [escape(title), escape(description)];
  const image = `${SITE}/static/image/social-card.jpg`;
  const imageAlt = 'Jared Burrows, Software Engineer — portrait beside the name and jaredsburrows.com';
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>${t}</title>
    <meta name="description" content="${d}">
    <link rel="stylesheet" href="/static/css/home.css" type="text/css">
    <link rel="stylesheet" href="/static/css/blog.css" type="text/css">
    <link rel="shortcut icon" href="/favicon.ico" type="image/x-icon">
    <link rel="icon" href="/favicon.ico" type="image/x-icon" sizes="16x16 32x32 48x48">
    <link rel="apple-touch-icon" href="/apple-touch-icon.png">
    <link rel="canonical" href="${url}">
    <link rel="alternate" type="application/atom+xml" title="${escape(BLOG_TITLE)}" href="/blog/feed.xml">
    <meta name="theme-color" content="#121211" media="(prefers-color-scheme: dark)">
    <meta name="theme-color" content="#faf9f7" media="(prefers-color-scheme: light)">

    <!-- OpenGraph Meta - https://ogp.me/ -->
    <meta property="og:type" content="${type}">
    <meta property="og:title" content="${t}">
    <meta property="og:description" content="${d}">
    <meta property="og:site_name" content="Jared Burrows">
    <meta property="og:url" content="${url}">
    <meta property="og:image" content="${image}">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta property="og:image:alt" content="${imageAlt}">
    <!-- End OpenGraph Meta - https://ogp.me/ -->

    <!-- Twitter Meta -->
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:site" content="@jaredsburrows">
    <meta name="twitter:domain" content="jaredsburrows.com">
    <meta name="twitter:title" content="${t}">
    <meta name="twitter:description" content="${d}">
    <meta name="twitter:image" content="${image}">
    <meta name="twitter:image:alt" content="${imageAlt}">
    <meta name="twitter:url" content="${url}">
    <!-- End Twitter Meta -->
${head}  </head>
  <body>
    <div class="wrap blog">
      <header class="meta">
        <a href="/">Jared Burrows</a>${trail}
      </header>
      <main>
${main}
      </main>
      <footer>
${foot}        <a href="/blog/feed.xml">Atom feed</a>
      </footer>
    </div>
  </body>
</html>
`;
};

const PERSON = { '@type': 'Person', '@id': `${SITE}/#person`, name: 'Jared Burrows', url: `${SITE}/` };
// The homepage's WebSite.hasPart names the blog the same way.
const BLOG_NODE = { '@type': 'Blog', '@id': `${BLOG}#blog`, name: 'Blog', url: BLOG };

/** The page's one JSON-LD block: these nodes, and the path to the page. */
const jsonLd = (nodes: object[], ...trail: { name: string, url: string }[]): string => {
  const breadcrumbs = {
    '@type': 'BreadcrumbList',
    itemListElement: [PERSON, ...trail].map(({ name, url }, index) => ({ '@type': 'ListItem', position: index + 1, name, item: url })),
  };
  // < and > as JSON escapes, so that no text can end the script element.
  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': [...nodes, breadcrumbs] }, null, 2)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `    <script type="application/ld+json">
${json}
    </script>
`;
};

const postPage = ({ url, title, description, date, updated, html }: Post): string => {
  const posting = {
    '@type': 'BlogPosting',
    '@id': `${url}#post`,
    headline: title,
    description,
    url,
    mainEntityOfPage: url,
    datePublished: noon(date),
    dateModified: noon(updated),
    author: PERSON,
    publisher: { '@id': PERSON['@id'] },
    isPartOf: BLOG_NODE,
  };
  const updatedLine = updated === date ? '' : `
              <span class="dot">·</span>
              <span>updated ${timeElement(updated)}</span>`;
  // A search result cuts a title at about 60 characters.
  const withSite = `${title} — jaredsburrows.com`;
  // The body is not indented: spaces inside a pre would show.
  return page({
    title: [...withSite].length > 60 ? title : withSite,
    description,
    url,
    type: 'article',
    head: `    <meta property="article:published_time" content="${noon(date)}">
    <meta property="article:modified_time" content="${noon(updated)}">
${jsonLd([posting], BLOG_NODE, { name: title, url })}`,
    trail: `
        <span class="dot">·</span>
        <a href="/blog/">Blog</a>`,
    foot: `        <a href="/blog/">All posts</a>
`,
    main: `        <article class="post">
          <header class="id-text">
            <h1>${escape(title)}</h1>
            <div class="meta">
              ${timeElement(date)}${updatedLine}
            </div>
          </header>
${html}
        </article>`,
  });
};

/** The rows are the homepage's open-source rows, with a date for the arrow. */
const indexPage = (posts: Post[]): string => page({
  title: BLOG_TITLE,
  description: BLOG_DESCRIPTION,
  url: BLOG,
  type: 'website',
  head: jsonLd([{
    ...BLOG_NODE,
    description: BLOG_DESCRIPTION,
    author: PERSON,
    publisher: { '@id': PERSON['@id'] },
    blogPost: posts.map(({ url, title, date }) => ({
      '@type': 'BlogPosting', '@id': `${url}#post`, headline: title, url, datePublished: noon(date), author: { '@id': PERSON['@id'] },
    })),
  }], BLOG_NODE),
  main: `        <h1>Blog</h1>
        <div class="projects">
          <nav aria-label="Posts">
${posts.map(({ slug, title, description, date }) => `            <a href="/blog/${slug}">
              <span class="t">${escape(title)}</span>
              <span class="d">${escape(description)}</span>
              ${timeElement(date, ' class="ar"')}
            </a>`).join('\n')}
          </nav>
        </div>`,
});

const lastUpdated = (posts: Post[]): string => posts.map(({ updated }) => updated).sort().at(-1) as string;

const feed = (posts: Post[]): string => {
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">
  <id>${BLOG}</id>
  <title>${escape(BLOG_TITLE)}</title>
  <subtitle>${escape(BLOG_DESCRIPTION)}</subtitle>
  <link rel="alternate" type="text/html" href="${BLOG}"/>
  <link rel="self" type="application/atom+xml" href="${FEED}"/>
  <updated>${noon(lastUpdated(posts))}</updated>
  <author>
    <name>Jared Burrows</name>
    <uri>${SITE}/</uri>
  </author>
${posts.map((post) => `  <entry>
    <id>${post.url}</id>
    <title>${escape(post.title)}</title>
    <link rel="alternate" type="text/html" href="${post.url}"/>
    <published>${noon(post.date)}</published>
    <updated>${noon(post.updated)}</updated>
    <summary>${escape(post.description)}</summary>
    <content type="html">${escape(post.feedHtml)}</content>
  </entry>
`).join('')}</feed>
`;
};

/** sitemap.xml with its /blog/ entries replaced and every other byte kept. */
const withBlogEntries = (sitemap: string, posts: Post[]): string => {
  const others = sitemap.replace(/\s*<url>\s*<loc>https:\/\/jaredsburrows\.com\/blog\/[^<]*<\/loc>[\s\S]*?<\/url>/g, '');
  const entry = (url: string, date: string) => `
  <url>
    <loc>${url}</loc>
    <lastmod>${date}T00:00:00+00:00</lastmod>
    <priority>0.50</priority>
  </url>`;
  const entries = posts.length === 0 ? '' : entry(BLOG, lastUpdated(posts)) + posts.map(({ url, updated }) => entry(url, updated)).join('');
  return others.replace(/\s*<\/urlset>/, (end) => entries + end);
};

const build = (): void => {
  const postsDir = path.join(root, 'posts');
  const names = fs.existsSync(postsDir) ? fs.readdirSync(postsDir).filter((name) => !name.startsWith('.')) : [];
  const output = new Map<string, string>();
  // Newest first; the slug starts with the date.
  const posts = names.sort().reverse().map((name) => {
    try {
      const post = readPost(name);
      output.set(`${post.slug}.html`, postPage(post));
      return post;
    } catch (error) {
      throw new Error(`posts/${name}: ${(error as Error).message}`);
    }
  });
  if (posts.length > 0) {
    output.set('index.html', indexPage(posts));
    output.set('feed.xml', feed(posts));
  }
  const sitemapFile = path.join(root, 'sitemap.xml');
  const sitemap = withBlogEntries(fs.readFileSync(sitemapFile, 'utf8'), posts);

  const blogDir = path.join(root, 'blog');
  if (posts.length > 0) fs.mkdirSync(blogDir, { recursive: true });
  for (const name of fs.existsSync(blogDir) ? fs.readdirSync(blogDir) : []) {
    if ((name.endsWith('.html') || name === 'feed.xml') && !output.has(name)) fs.rmSync(path.join(blogDir, name));
  }
  for (const [name, content] of output) fs.writeFileSync(path.join(blogDir, name), content);
  fs.writeFileSync(sitemapFile, sitemap);
  console.log(`✓ blog: ${posts.length} ${posts.length === 1 ? 'post' : 'posts'}`);
};

try {
  build();
} catch (error) {
  console.error(`✗ ${(error as Error).message}`);
  process.exitCode = 1;
}
