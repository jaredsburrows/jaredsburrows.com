(() => {
  'use strict';

  // Source of static/js/home.js, which `npm run build` writes. Never edit the
  // .js. validate-site.ts checks that index.html has the elements cast to
  // HTMLElement below.

  // Only the digits. The wording is in the HTML.
  (document.getElementById('year') as HTMLElement).textContent = `${new Date().getFullYear()}`;

  // Live counts. index.html has a snapshot, which `npm run refresh-stats`
  // updates, for when a request fails.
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
      // keep the count in the HTML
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
      // keep the value in the HTML
    }
  })();

  // Makes the talk rows in index.html an accordion. The slides and video load
  // when a row is first opened.

  // YouTube and Speaker Deck refuse to load in a file:// page, which sends no
  // referer, so local previews link to them instead.
  const LOCAL = window.location.protocol === 'file:';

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

  /** @param allow Permissions the player gets. */
  const embed = (src: string, title: string, allow: string): HTMLIFrameElement => {
    const frame = el('iframe');
    frame.src = src;
    frame.title = title;
    frame.setAttribute('loading', 'lazy');
    // Only what each player uses. Do not add `allowfullscreen`: `allow` wins
    // over it, and Chrome warns when a frame has both.
    frame.setAttribute('allow', allow);
    // YouTube fails with Error 153 when it gets no referer. Set on the frame
    // too, so a change to the document's policy cannot break the videos.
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

    // Start closed, unless home.css already opened the talks because this
    // script was late (the toggle is then hidden), or the focus is in the
    // panel. Must be read before the row becomes a button, which ends both.
    const startsOpen = getComputedStyle(toggle).visibility === 'hidden' || panel.contains(document.activeElement);

    // A button only once it works. The markup has a span.
    const row = el('button', 'talk-row');
    row.type = 'button';
    row.append(...plain.childNodes);
    plain.replaceWith(row);

    // Set here because it is only true once this script runs. A closed panel is
    // only hidden visually, so inert keeps its links out of the tab order and
    // the accessibility tree.
    panel.id = `talk-panel-${index + 1}`;
    row.setAttribute('aria-controls', panel.id);
    setOpen(item, startsOpen);

    let loaded = false;
    row.addEventListener('click', () => {
      const open = !item.classList.contains('open');
      setOpen(item, open);
      if (!open) return;
      // close any other open talk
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
