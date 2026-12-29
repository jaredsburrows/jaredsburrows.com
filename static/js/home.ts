(() => {
  'use strict';

  // `as HTMLElement` below is a type assertion, not code: it compiles to
  // nothing. Each one marks a lookup whose element index.html is required to
  // contain -- validate-site.ts is what holds that end of the contract. They
  // are assertions rather than runtime guards so this file behaves exactly as
  // it did before it was type checked.
  //
  // This file is the SOURCE. The browser is served static/js/home.js, emitted
  // from here by `npm run build` and committed alongside; CI rebuilds and
  // diffs to prove the two agree.

  // © year — auto-updates the digits only; the wording lives in the HTML.
  (document.getElementById('year') as HTMLElement).textContent = `${new Date().getFullYear()}`;

  // Live stats (fall back to baked-in text when offline/rate-limited).
  // The baked-in numbers are a snapshot that `npm run refresh-stats` retakes
  // when someone runs it, so they drift, and this swap is visible whenever they
  // have. The <head> preconnect hints exist to make it land sooner.
  (async () => {
    try {
      const response = await fetch('https://api.github.com/users/jaredsburrows');
      if (!response.ok) return;
      const { followers } = await response.json();
      if (Number.isFinite(followers)) {
        (document.getElementById('gh-followers') as HTMLElement).textContent =
          `${followers.toLocaleString('en-US')} followers on GitHub`;
      }
    } catch {
      // keep baked-in count
    }
  })();

  (async () => {
    try {
      const response = await fetch('https://api.stackexchange.com/2.3/users/950427?site=stackoverflow');
      if (!response.ok) return;
      const { items } = await response.json();
      const reputation = items?.[0]?.reputation;
      if (Number.isFinite(reputation)) {
        (document.getElementById('so-rep') as HTMLElement).textContent =
          `${reputation.toLocaleString('en-US')} rep on Stack Overflow`;
      }
    } catch {
      // keep baked-in value
    }
  })();

  // Talks — the rows are already in index.html, where a reader without
  // JavaScript and a crawler that runs none both find them; validate-site.ts
  // holds that markup to talks.ts. Nothing here builds a row or reads
  // window.TALKS. This only makes the rows an accordion: each expands in place,
  // and its slide/video embeds are built on first expand from the ids the
  // markup carries.

  // YouTube and Speaker Deck refuse to be framed by a page with a null
  // referer, which is what file:// sends — so local previews get thumbnail
  // links instead of iframes.
  const LOCAL = window.location.protocol === 'file:';

  /**
   * Returns the concrete element type, which is what lets callers below set
   * `.src`, `.type` and `.href` without an assertion.
   */
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = '',
    text = '',
  ): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  /** @param allow Permissions delegated to the frame, per provider. */
  const embed = (src: string, title: string, allow: string): HTMLIFrameElement => {
    const frame = el('iframe');
    frame.src = src;
    frame.title = title;
    frame.setAttribute('loading', 'lazy');
    // Least privilege, per provider: callers delegate only the capabilities
    // their player uses, so the slide deck gets no EME (a Widevine
    // device-identifier surface) or picture-in-picture. Not a live hole —
    // `allow` can only hand a frame permissions this document already holds.
    // Both players use fullscreen, so both lists keep it. `allowfullscreen` is
    // not set: `allow` wins over it, and Chrome logs a warning for the pair.
    frame.setAttribute('allow', allow);
    // Not redundant with the _headers Referrer-Policy: that one belongs to the
    // document, and a Cloudflare zone rule rewrote it to same-origin in
    // September 2026, stripping the referer cross-origin and leaving YouTube's
    // player at Error 153. The rule is fixed, but the attribute pins the policy
    // to the frames themselves, so no later change to the document policy — a
    // zone setting, a _headers edit — can take their referer away again.
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    return frame;
  };

  const card = (href: string, thumb: string, label: string): HTMLAnchorElement => {
    const link = el('a', 'talk-ext');
    Object.assign(link, { href, target: '_blank', rel: 'noopener' });
    link.setAttribute('aria-describedby', 'new-tab');
    const img = el('img');
    img.src = thumb;
    img.alt = '';
    img.setAttribute('loading', 'lazy');
    link.append(img, el('span', 'cap', `${label} ↗`));
    return link;
  };

  /**
   * @param title The talk's title, for the frames' accessible names.
   * @param youtube The row's data-youtube, if the talk has a video.
   * @param speakerdeck The row's data-speakerdeck, if the talk has slides.
   */
  const appendEmbeds = (body: HTMLElement, title: string, youtube?: string, speakerdeck?: string) => {
    if (youtube) {
      body.append(LOCAL
        ? card(`https://www.youtube.com/watch?v=${youtube}`,
               `https://img.youtube.com/vi/${youtube}/hqdefault.jpg`,
               'Watch on YouTube')
        : embed(`https://www.youtube-nocookie.com/embed/${youtube}`, `${title} (video)`,
                'fullscreen; encrypted-media; picture-in-picture'));
    }
    if (speakerdeck) {
      body.append(LOCAL
        ? card(`https://speakerdeck.com/player/${speakerdeck}`,
               `https://speakerd.s3.amazonaws.com/presentations/${speakerdeck}/slide_0.jpg`,
               'View slides on Speaker Deck')
        : embed(`https://speakerdeck.com/player/${speakerdeck}`, `${title} (slides)`,
                'fullscreen'));
    }
  };

  /** Everything that says whether a talk is open, kept in step. */
  const setOpen = (item: HTMLElement, open: boolean) => {
    item.classList.toggle('open', open);
    (item.querySelector('.talk-row') as HTMLElement).setAttribute('aria-expanded', String(open));
    (item.querySelector('.talk-panel') as HTMLElement).inert = !open;
    (item.querySelector('.tg') as HTMLElement).textContent = open ? '−' : '+';
  };

  const list = document.getElementById('talks-list') as HTMLElement;
  for (const [index, item] of list.querySelectorAll<HTMLElement>('.talk').entries()) {
    const plain = item.querySelector('.talk-row') as HTMLElement;
    const panel = item.querySelector('.talk-panel') as HTMLElement;
    const body = item.querySelector('.talk-body') as HTMLElement;
    const toggle = plain.querySelector('.tg') as HTMLElement;

    // Closed, unless this script is so late that the reader is already in
    // there: home.css lays the talks open after three seconds without it (the
    // hidden glyph says so), and focus opens a panel sooner. Closing one then
    // would move the page under them. Read before the button goes in, which
    // ends both. The embeds still wait for a click.
    const startsOpen = getComputedStyle(toggle).visibility === 'hidden' || panel.contains(document.activeElement);

    // The row is a span in the markup: until this script wires it nothing can
    // open it, and a button that does nothing should not be announced or be a
    // tab stop. The children move over as they are, so the row looks the same.
    const row = el('button', 'talk-row');
    row.type = 'button';
    row.append(...plain.childNodes);
    plain.replaceWith(row);

    // All of this is set here rather than written in the markup, because it
    // is only true once this script is running: without it nothing can expand
    // a row, and index.html lays every panel open instead. aria-controls tells
    // assistive technology which element the row expands, and the id it points
    // at exists for nothing else. The collapse itself is visual-only (0fr rows
    // + overflow hidden), so inert is what keeps the hidden links and iframes
    // out of the tab order and accessibility tree.
    panel.id = `talk-panel-${index + 1}`;
    row.setAttribute('aria-controls', panel.id);
    setOpen(item, startsOpen);

    let loaded = false;
    row.addEventListener('click', () => {
      const open = !item.classList.contains('open');
      setOpen(item, open);
      if (!open) return;
      // accordion: close any other open talk
      for (const other of list.querySelectorAll<HTMLElement>('.talk.open')) {
        if (other !== item) setOpen(other, false);
      }
      if (!loaded) {
        loaded = true;
        appendEmbeds(
          body,
          (row.querySelector('.tt') as HTMLElement).textContent ?? '',
          item.dataset.youtube,
          item.dataset.speakerdeck,
        );
      }
    });
  }
})();
