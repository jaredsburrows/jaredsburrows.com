(() => {
  'use strict';

  // Registers the talks as tools for an agent in the browser.
  // https://webmachinelearning.github.io/webmcp/
  //
  // The tools repeat those in src/mcp.mts, which a classic script cannot
  // import. .github/webmcp.test.mts checks that both match.
  //
  // Source of static/js/webmcp.js, which `npm run build` writes. Never edit the
  // .js.

  // Early Chrome builds had it on navigator.
  const modelContext = document.modelContext ?? navigator.modelContext;
  if (!modelContext) return;

  // No talks means talks.js did not load. Register nothing, rather than a tool
  // that says there are none.
  const talks = window.TALKS ?? [];
  if (!talks.length) return;

  // The date is part of the id because two talks share a title.
  const talkId = (talk: Talk): string => {
    const slug = talk.title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return `${talk.date}-${slug}`;
  };

  const summary = (talk: Talk) => ({
    id: talkId(talk),
    date: talk.date,
    title: talk.title,
    where: talk.where,
    location: talk.location,
    ...(talk.link ? { link: talk.link } : {}),
    ...(talk.speakerdeck ? { slides: `https://speakerdeck.com/player/${talk.speakerdeck}` } : {}),
    ...(talk.youtube ? { video: `https://www.youtube.com/watch?v=${talk.youtube}` } : {}),
  });

  // Lets an agent call the tools without asking.
  const annotations = { readOnlyHint: true };

  const tools: ModelContextTool[] = [
    {
      name: 'list_talks',
      description: "List Jared Burrows' conference talks, newest first. Returns each talk's id, date, title, venue, location and links; call get_talk for the abstract.",
      inputSchema: {
        type: 'object',
        properties: {
          year: { type: 'integer', description: 'Only talks given in this calendar year.' },
        },
        additionalProperties: false,
      },
      annotations,
      execute: async ({ year }) => ({
        talks: (year === undefined
          ? talks
          : talks.filter((talk) => Number(talk.date.slice(0, 4)) === Number(year))
        ).map(summary),
      }),
    },
    {
      name: 'get_talk',
      description: 'Get one talk in full, including its abstract, by the id that list_talks returns.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'A talk id, for example 2017-11-08-the-road-to-single-dex.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      annotations,
      execute: async ({ id }) => {
        const wanted = String(id ?? '');
        const talk = talks.find((candidate) => talkId(candidate) === wanted);
        // Returned, not thrown: a rejected execute reaches the agent without
        // its message.
        if (!talk) {
          return { error: `No talk with id ${JSON.stringify(wanted)}. Valid ids: ${talks.map(talkId).join(', ')}.` };
        }
        return { ...summary(talk), description: talk.description ?? [] };
      },
    },
  ];

  // A browser may refuse a tool by rejecting the promise, or by throwing in
  // early Chrome builds. Neither should show as an error on the page.
  for (const tool of tools) {
    (async () => {
      try {
        await modelContext.registerTool(tool);
      } catch {
        // the page works without the tools
      }
    })();
  }
})();
