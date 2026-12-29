"use strict";
(() => {
    'use strict';
    document.getElementById('year').textContent = `${new Date().getFullYear()}`;
    (async () => {
        try {
            const response = await fetch('https://api.github.com/users/jaredsburrows');
            if (!response.ok)
                return;
            const { followers } = await response.json();
            if (Number.isFinite(followers)) {
                document.getElementById('gh-followers').textContent =
                    `${followers.toLocaleString('en-US')} followers on GitHub`;
            }
        }
        catch {
        }
    })();
    (async () => {
        try {
            const response = await fetch('https://api.stackexchange.com/2.3/users/950427?site=stackoverflow');
            if (!response.ok)
                return;
            const { items } = await response.json();
            const reputation = items?.[0]?.reputation;
            if (Number.isFinite(reputation)) {
                document.getElementById('so-rep').textContent =
                    `${reputation.toLocaleString('en-US')} rep on Stack Overflow`;
            }
        }
        catch {
        }
    })();
    const LOCAL = window.location.protocol === 'file:';
    const el = (tag, className = '', text = '') => {
        const node = document.createElement(tag);
        if (className)
            node.className = className;
        if (text)
            node.textContent = text;
        return node;
    };
    const embed = (src, title, allow) => {
        const frame = el('iframe');
        frame.src = src;
        frame.title = title;
        frame.setAttribute('loading', 'lazy');
        frame.setAttribute('allow', allow);
        frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
        return frame;
    };
    const card = (href, thumb, label) => {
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
    const appendEmbeds = (body, title, youtube, speakerdeck) => {
        if (youtube) {
            body.append(LOCAL
                ? card(`https://www.youtube.com/watch?v=${youtube}`, `https://img.youtube.com/vi/${youtube}/hqdefault.jpg`, 'Watch on YouTube')
                : embed(`https://www.youtube-nocookie.com/embed/${youtube}`, `${title} (video)`, 'fullscreen; encrypted-media; picture-in-picture'));
        }
        if (speakerdeck) {
            body.append(LOCAL
                ? card(`https://speakerdeck.com/player/${speakerdeck}`, `https://speakerd.s3.amazonaws.com/presentations/${speakerdeck}/slide_0.jpg`, 'View slides on Speaker Deck')
                : embed(`https://speakerdeck.com/player/${speakerdeck}`, `${title} (slides)`, 'fullscreen'));
        }
    };
    const setOpen = (item, open) => {
        item.classList.toggle('open', open);
        item.querySelector('.talk-row').setAttribute('aria-expanded', String(open));
        item.querySelector('.talk-panel').inert = !open;
        item.querySelector('.tg').textContent = open ? '−' : '+';
    };
    const list = document.getElementById('talks-list');
    for (const [index, item] of list.querySelectorAll('.talk').entries()) {
        const plain = item.querySelector('.talk-row');
        const panel = item.querySelector('.talk-panel');
        const body = item.querySelector('.talk-body');
        const toggle = plain.querySelector('.tg');
        const startsOpen = getComputedStyle(toggle).visibility === 'hidden' || panel.contains(document.activeElement);
        const row = el('button', 'talk-row');
        row.type = 'button';
        row.append(...plain.childNodes);
        plain.replaceWith(row);
        panel.id = `talk-panel-${index + 1}`;
        row.setAttribute('aria-controls', panel.id);
        setOpen(item, startsOpen);
        let loaded = false;
        row.addEventListener('click', () => {
            const open = !item.classList.contains('open');
            setOpen(item, open);
            if (!open)
                return;
            for (const other of list.querySelectorAll('.talk.open')) {
                if (other !== item)
                    setOpen(other, false);
            }
            if (!loaded) {
                loaded = true;
                appendEmbeds(body, row.querySelector('.tt').textContent ?? '', item.dataset.youtube, item.dataset.speakerdeck);
            }
        });
    }
})();
