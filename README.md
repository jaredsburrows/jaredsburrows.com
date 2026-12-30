# jaredsburrows.com

My blog, presentations, GitHub, and social links.

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![Build](https://github.com/jaredsburrows/jaredsburrows.com/workflows/build/badge.svg)](https://github.com/jaredsburrows/jaredsburrows.com/actions)
[![Twitter Follow](https://img.shields.io/twitter/follow/jaredsburrows.svg?style=social)](https://twitter.com/jaredsburrows)

Personal website. Cloudflare Workers serves the repo from its edge; seven routes — `/`, `/api/`, `/mcp`, `/a2a`, `/oauth/authorize`, `/oauth/token` and `/404` — also run `src/worker.mts` (see "The Worker"). Everything served is a file committed here — the only compiled output is `static/js/*.js`, built from the `.ts` beside it and committed too (see "Browser scripts").

### Preview the website

Open `index.html` in a browser, or serve the directory:

```
python3 -m http.server
```

If an edit doesn't show up, hard-refresh (Cmd+Shift+R) — the browser may
cache JS/CSS between refreshes.

For a production-parity preview (Cloudflare `_headers`: CSP, caching, 404 page):

```
npx wrangler dev
```

### Caching

Production TTLs live in `_headers`: CSS/JS cache for an hour, images and icons
for 30 days, `/` is fetched again on every view and `/api/` after an hour — so changes converge on their own,
no cache-busting query strings.

### Content Security Policy

The policy is in `_headers`. No inline script or style runs unless its SHA-256
is listed there, so after editing one — the analytics snippets, the `<noscript>`
styles in `index.html`, the `<style>` in `api/index.html` — run
`node .github/validate-site.ts` and paste the hash it prints. `style` and `on*`
attributes are blocked outright. A host that serves scripts or styles has to be
in the validator's `CODE_SOURCES` too.

Cloudflare injects one more inline script into every HTML page, for bot
detection. It differs on each request, so it cannot be hashed. `src/worker.mts`
adds a new nonce to `script-src` on `/`, `/api/` and `/404`, and Cloudflare
copies it onto that script. Three things follow:

- Those pages are sent `private` in `Cache-Control`, and always whole, never as
  a 304. A shared cache would give one visitor's nonce to the next, and a 304
  would leave a stored page on an old policy.
- The 404 page for a path that does not exist never passes through the Worker,
  so the injected script is blocked there and the browser console says so. The
  page itself has no scripts. Routing every unknown path through the Worker
  would bill each one to silence that.
- `index.html` repeats the policy in a meta tag for local previews. Cloudflare
  does not read a nonce from there, and a browser enforces both policies, so
  that copy keeps `'unsafe-inline'` in `script-src` where the header has hashes.
  CI requires exactly that difference and no other.

A tag added in Google Tag Manager as Custom HTML is an inline script and will be
blocked. The container holds only the Google tag today.

Considered and left out:

- `sandbox` on the talk embeds. Both players need `allow-scripts` and
  `allow-same-origin`, and with those two a cross-origin frame is already held
  back by the browser from most of what the attribute stops.
- `Cross-Origin-Resource-Policy: same-origin` on static files. The avatar, icon
  and social card are published for other sites to load, and the rest is public.

### Browser scripts

`static/js/home.ts`, `static/js/talks.ts` and `static/js/webmcp.ts` are the
sources. `npm run build` compiles each to the `.js` beside it, and **those
`.js` files are committed** — `index.html` loads them by path and Cloudflare
serves this directory as-is, which is also what keeps `index.html` working when
opened straight from `file://`.

Never hand-edit `static/js/*.js`. Edit the `.ts`, run `npm run build`, and commit
both. CI rebuilds and fails if the committed output disagrees with its source, so
a forgotten build cannot ship the previous JavaScript behind a correct-looking
diff.

Compiling is the whole reason these files are the exception: the comments in the
sources would otherwise be downloaded by every visitor, since this file is not
minified. Stripping them saves about 1.4 KB gzipped on `home.js`.

### Add a talk

Add one entry to `static/js/talks.ts`, run `npm run build`, then mirror it into
the three hand-written copies: `index.html`, `api/talks.json` (see below) and
`index.md`. CI fails if any of them disagrees with `talks.ts`.

The talks are markup in `index.html`, not something `home.js` builds, so the
list is there for a reader without JavaScript and for a crawler that runs none.
Their slide decks are in the head as JSON-LD, and the talks are in `index.md`
with their abstracts. Each copy has one canonical form, and the check prints it — run this
and paste each block it gives you where it says: over the `<div
id="talks-list">` element, into the JSON-LD `@graph`, and under `## Talks`.

```
node .github/validate-site.ts
```

`home.js` only turns those rows into an accordion, reading the Speaker Deck and
YouTube ids from each row's `data-` attributes.
`.github/talks-accordion.test.mts` mounts the page both ways — scripting off,
and with the real scripts running — and checks each.

### API

`/api/talks.json` serves the talks as JSON, described by `api/openapi.json`
(OpenAPI 3.1) and documented at `/api/`. `/.well-known/api-catalog` advertises
all three as an [RFC 9727](https://www.rfc-editor.org/rfc/rfc9727) linkset, so
an agent can find the API without being told where it is.

`static/js/talks.ts` stays the source a human edits — the homepage loads its
compiled `talks.js` directly, including over `file://`, which a `fetch` of the
JSON would break. `api/talks.json` is its published copy. To regenerate it after
editing a talk (build first, so the snippet reads the new data):

```
npm run build
node -e 'global.window={};require("./static/js/talks.js");
require("fs").writeFileSync("api/talks.json",
  JSON.stringify({talks:window.TALKS},null,2)+"\n")'
```

The files answer `GET` and `HEAD` only. `_headers` sets `Allow: GET, HEAD` on
`/api/*`, which the asset router also applies to its 405s, and
`Access-Control-Allow-Origin: *` on each JSON file so a page on any origin can
read it.

### Compression

Cloudflare compresses a [fixed list of media types](https://developers.cloudflare.com/speed/optimization/content/compression/)
by default, and the registered types some files here have to be served as are
not on it. Neither `_headers` nor the Worker can change that; one zone rule can.
It lives in the dashboard, not in this repo (Rules > Create rule > Compression
Rule):

- **Rule name**: `Compress JSON media types`
- **When incoming requests match**: Custom filter expression

  ```
  (http.response.content_type.media_type in {"application/openapi+json" "application/linkset+json" "application/mcp-server-card+json"})
  ```

- **Compression options**: Enable Brotli and Gzip compression (in the API:
  action `compress_response`, algorithms `[{"name": "auto"}]`)

To check it, look for `content-encoding` in:

```
curl -s -o /dev/null -D - -H 'Accept-Encoding: br, gzip' https://jaredsburrows.com/api/openapi.json
```

### Refresh the baked-in counts

The GitHub follower and Stack Overflow reputation counts in `index.html` are
what a crawler sees, and what a visitor sees until `home.js` has fetched live
ones. To bring them up to date, run this and commit the diff:

```
npm run refresh-stats
```

It changes nothing if either API fails. No workflow runs it, because one would
need write access to the repository.

### Markdown twin of the homepage

`index.md` is a hand-written copy of `index.html` for agents that ask for
Markdown instead of HTML. It opens with the H1, then quotes the page's
`<meta name="description">` as a summary blockquote — the site's one description
of itself, not a second one. Prose may follow that blockquote, but only carrying
what the summary does not already say: the description is cut to fit a search
result (CI holds it to 160 characters), so what it leaves out of the bio is the
paragraph under it. Edit the file whenever you edit the homepage: CI fails if the
blockquote stops matching the meta description, or if the talks, abstracts
included, stop matching `static/js/talks.js`. `<link rel="alternate"
type="text/markdown">` in the head points at it, and `_headers` sends
`Link: <https://jaredsburrows.com/>; rel="canonical"` with it, so a search
engine files the copy under the page.

### Experience list

The jobs are rows in `index.html` and lines in `index.md`. Edit the rows, then
run `node .github/validate-site.ts`: it prints the lines to paste into
`index.md`.

### Open source list

The projects are rows in `index.html` and lines in `index.md` and `llms.txt`.
Edit the rows, then run `node .github/validate-site.ts`: it prints the lines to
paste into the other two. Describe a project from its repository description, and
leave star counts out.

### Structured data

The homepage carries one JSON-LD block with one `@graph`: the `Person`, the
`WebSite`, a `ProfilePage` about the person, and a `PresentationDigitalDocument`
for each slide deck in `talks.ts` (two decks share a title, so tell them apart by
id). They refer to each other by `@id`
(`https://jaredsburrows.com/#person` and `/#website`), and CI fails if a
reference is misspelled or a deck differs from `talks.ts`. A deck's `url` is its
public Speaker Deck page, which the id does not give away, so add a new deck's
page to `DECK_PAGES` in `.github/validate-site.ts`. Put only facts the site
itself states in there; the full name in `alternateName` is the one exception.
The talks are not `Event`s, which are for events people can still book, and the
recordings are left out: a `VideoObject` needs an upload date, and none is
recorded here.

### MCP server

`POST /mcp` is a Model Context Protocol server over the talks, implementing
protocol revision `2026-07-28` and only that revision. It exposes two tools,
`list_talks` and `get_talk`, and keeps no session — every request carries its
own protocol version and client capabilities in `params._meta`, mirrored into
the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers, which the
server checks against the body. Clients speaking the older handshake-based
revisions get an `UnsupportedProtocolVersion` error rather than a second code
path to maintain.

Two talks share the title "The Road to Single Dex", so talks are keyed by
`{date}-{slug}` — `2017-06-22-the-road-to-single-dex` — not by title.

Its server card is published three times from one source: `mcp/server-card` is
the location [SEP-2127](https://modelcontextprotocol.io/seps/2127-mcp-server-cards)
reserves, and `.well-known/mcp/server-card.json` and `.well-known/mcp.json` are
the paths today's scanners probe. Edit `mcp/server-card` and copy it to both;
`validate-site.ts` fails the build if the three ever differ, if the card's
endpoint stops matching the Worker, or if its tool list stops matching
`src/mcp.mts`. `/.well-known/ard.json` carries the entry that points a client
at the card, which is the discovery path SEP-2127 specifies.

```
node --test src/mcp.test.mts
```

### A2A agent

`/.well-known/agent-card.json` is an [A2A](https://a2a-protocol.org/latest/specification/)
1.0 Agent Card, and `POST /a2a` is the JSON-RPC endpoint it names. It answers
`SendMessage` with one Message — a sentence and the same answer as JSON — built
by the MCP server's own `callTool`, so the two protocols cannot disagree about
the talks. A message naming a talk id gets that talk; one naming a year gets
that year's talks; anything else gets the whole list. Nothing creates a task,
so the task, streaming and push-notification methods return the errors A2A
defines for them, and a request without `A2A-Version: 1.0` gets
`VersionNotSupportedError`.

`validate-site.ts` pins the card's URL, binding, protocol version, version and
skill ids to `src/a2a.mts`, and the URL to `run_worker_first`.

```
node --test src/a2a.test.mts
```

### WebMCP

`static/js/webmcp.ts` registers the MCP server's two tools, `list_talks` and
`get_talk`, with the browser through [WebMCP](https://webmachinelearning.github.io/webmcp/)
(`document.modelContext.registerTool()`), so an agent driving the tab can ask
for the talks instead of scraping the accordion. They answer from the
`window.TALKS` the page already loaded: no request, no Worker invocation. In a
browser without the API the script returns on its first line.

A browser script cannot import `src/mcp.mts`, so the tool definitions exist
twice. `src/mcp.mts` is the one to edit; `.github/webmcp.test.mts` mounts the
homepage, records what it registers, and fails until each tool is described and
answers exactly as the server's does.

```
npm run build && node --test .github/webmcp.test.mts
```

### Agent skills

`/.well-known/agent-skills/index.json` is an
[Agent Skills discovery index](https://github.com/cloudflare/agent-skills-discovery-rfc)
(v0.2.0) listing one skill, `jaredsburrows-talks`: how to look up the talks
through the JSON, the MCP server or the Markdown homepage. The skill itself is
`.well-known/agent-skills/jaredsburrows-talks/SKILL.md`.

The index carries a SHA-256 of that file, and a client must reject a skill whose
bytes do not match it — so **any edit to the `SKILL.md` needs the digest updated
in the same commit**. `validate-site.ts` recomputes it and prints the value to
paste when the two disagree, or:

```
shasum -a 256 .well-known/agent-skills/jaredsburrows-talks/SKILL.md
```

The same check fails the build if the skill's frontmatter stops matching the
index, if a URL in it stops naming a file here, or if it stops naming a tool or
the protocol revision `src/mcp.mts` exports.

### OAuth metadata

Nothing here needs a token, and the OAuth metadata is how the site says so to a
client that asks in OAuth. `/.well-known/oauth-protected-resource`
([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)) names this origin as the
resource and lists no scopes and no bearer methods.
`/.well-known/oauth-authorization-server`
([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)) lists no grant types and no
response types, and `/oauth/jwks.json` is an empty key set.

A document that names an authorization endpoint and a token endpoint is making a
claim about two URLs, so both exist: `src/oauth.mts` answers `/oauth/authorize`
with a refusal that never redirects and `/oauth/token` with
`unsupported_grant_type`, each pointing at `/auth.md`. Neither reads its input,
keeps state or holds a secret.

**The empty lists are the point, not a placeholder.** Adding a grant type, a
scope or a key advertises a flow this site does not implement, and
`validate-site.ts` fails the build if any of them stops being empty, if the two
documents disagree about the issuer, or if an endpoint in the metadata is not
one the Worker is routed for.

```
node --test src/oauth.test.mts
```

### Renew security.txt

Before `Expires` in `.well-known/security.txt` passes, set it to a date less
than a year ahead: CI warns from 60 days before and fails from 14.

### The Worker

`src/worker.mts` is the server code on this site. `_headers` and
`_redirects` cannot branch on a request header, so the Markdown negotiation on
`/` is a Worker: when the request names `text/markdown` in `Accept` — exactly,
with a non-zero q, and at least as preferred as `text/html` — it returns
`index.md` as the homepage; everything else gets the HTML. A header that names
one media type twice with disagreeing q-values states no preference at all, and
gets the HTML too.

Revalidation works on the Markdown only: `If-None-Match` and
`If-Modified-Since` are forwarded onto the `index.md` subrequest, so an agent
that already holds the Markdown homepage gets a 304 rather than the document
again. The HTML is always sent whole (see "Content Security Policy").

`assets.run_worker_first` in `wrangler.jsonc` scopes it to seven paths — `/`,
`/api/`, `/mcp`, `/a2a`, the two OAuth endpoints (see "OAuth metadata") and
`/404` — and `assets.binding` is what gives it `env.ASSETS.fetch`. All seven are
exact matches, so `/mcp` does not capture `/mcp/server-card` and `/oauth/token` does
not capture `/oauth/jwks.json` — both stay static assets. Every other path is matched by Cloudflare's asset router before
any code runs, so those requests are neither slowed down nor billed as Worker
invocations.

`/404` is there for its status alone. A path that does not exist is answered by
the asset router with `404.html` and a 404, and never reaches the Worker. But
the router also serves that file at `/404` as an ordinary page, with a 200 — a
page saying "Page not found" that reports success. The Worker returns the same
page there with a 404. `/404.html` and `/404/` are 301s to `/404` in
`_redirects`.

`/index.html`, `/index`, `/api/index.html`, `/api/index` and `/api` are 301s in
`_redirects`. The asset router would redirect all five itself, but with a 307,
which tells a crawler the move is temporary. CI requires these rules for every
page in the sitemap.

`/` must never be given a cache TTL. It has two representations on one URL, and
Cloudflare's cache keys only on the URL and `Accept-Encoding` — it ignores
`Vary` for every other request header, so a stored copy goes to every client
whatever its `Accept` says. What keeps them apart is that `/` is never stored:
Workers Assets serves it `max-age=0, must-revalidate`, so every hit goes back
through the Worker. One agent request against a cacheable `/` would leave the
Markdown in the edge cache for every browser and Googlebot behind it.

Two things hold that down, because there are two ways in. The Worker pins
`Cache-Control: public, max-age=0, must-revalidate` on the Markdown response:
that response is `/index.md`'s headers republished under `/`, so without the pin
a TTL on `/index.md` in `_headers` — which looks exactly as reasonable as the
one on `/static/js/*` — would land on `/`. And `validate-site.ts` fails the
build on any `Cache-Control`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`
or `Expires` that gives `/` itself a TTL — `max-age`, `s-maxage`,
`stale-while-revalidate` or `stale-if-error`, in `/`'s own rule or any glob that
matches it. Neither control covers the other's route. `Vary: Accept` stays for
downstream caches that do honour it.

What neither can see is the zone: an Edge Cache TTL in a Cloudflare Cache Rule
or Page Rule, "Cache Everything", or Browser Cache TTL all set a TTL for `/`
from the dashboard, override the response headers above, and produce no diff for
CI to fail on. If `/` is ever given a cache TTL, it has to be done there and
noticed there.

Wildcards never select Markdown: a browser ends its `Accept` with `*/*;q=0.8`
and `curl` sends nothing but `*/*`, so matching one would hand ordinary
visitors — and Googlebot — a page with no HTML in it. `src/worker.test.mts` is
that truth table; run it with `node --test src/worker.test.mts`.

Both directions are checkable locally, against the real asset router:

```
npx wrangler dev
curl -sI -H 'Accept: text/markdown' localhost:8787/ | grep -i -e content-type -e vary
curl -sI localhost:8787/ | grep -i content-type
```

### Update the avatar

The avatar is self-hosted (Gravatar's 5-minute cache TTL made it flash in on
every visit). To regenerate the three sizes from the Gravatar original:

```
curl -o /tmp/avatar.png "https://gravatar.com/avatar/115b70e2ab7a0aa826f998ee7f2b34baf32da88f0bf932ab5987d1350a50c85e?s=2048"
magick /tmp/avatar.png -resize 208x208 -strip -quality 84 static/image/avatar.webp
magick /tmp/avatar.png -resize 180x180 -strip apple-touch-icon.png
magick /tmp/avatar.png -resize 460x460 -strip -quality 85 static/image/avatar-460.jpg
```

Returning visitors may see the old photo for up to 30 days (image TTL above);
renaming the file — and its references in `index.html` and the `_headers`
preload — busts the cache immediately if that ever matters.

### Update the social card

`static/image/social-card.jpg` is the 1200×630 picture a shared link previews
with (`og:image` and `twitter:image` on both pages). Its source is
`docs/social-card.html`: a page laid out with the site's fonts and dark-theme
colors, never served, that exists to be photographed. Any Chromium will do:

```
chromium --headless --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1200,630 --screenshot=/tmp/social-card.png \
  "file://$PWD/docs/social-card.html"
magick /tmp/social-card.png -strip -sampling-factor 4:4:4 -quality 90 static/image/social-card.jpg
```

It embeds `avatar-460.jpg`, so run it again after updating the avatar. CI
measures the file and fails if `og:image:width` and `og:image:height` stop
matching it, or if it stops being wide enough for `summary_large_image`.

### Update the favicon

`favicon.ico` holds the "JB" monogram at 16, 32 and 48 px (search engines want
at least 48). The 16 px entry is the original bitmap, carried over untouched;
the other two are drawn from Helvetica Bold to match it:

```
magick -size 480x480 xc:none -fill black -font Helvetica-Bold -pointsize 347 \
  -gravity center -annotate +0+0 JB -trim +repage \
  -background none -gravity center -extent 480x480 /tmp/jb.png
magick "favicon.ico[0]" \( /tmp/jb.png -resize 32x32 \) \( /tmp/jb.png -resize 48x48 \) /tmp/favicon.ico
mv /tmp/favicon.ico favicon.ico
```

License
=======

```
Copyright (C) 2026 Jared Burrows

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

   https://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```
