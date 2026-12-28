// Refreshes the two counts baked into index.html: GitHub followers and Stack
// Overflow reputation. home.js replaces both with live numbers in the browser,
// so these are what a crawler reads, what a visitor sees until the APIs answer,
// and all there is when they do not.
//
// Run by hand: `npm run refresh-stats`, then review the diff and commit it.
// There is no scheduled workflow on purpose: it would need permission to write
// to the repository, to keep two numbers fresh that every browser refreshes
// anyway.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Stats {
  followers: number;
  reputation: number;
}

/** The slice of `fetch` this uses, so a test can pass one that never connects. */
type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

// The same two requests home.ts makes.
const GITHUB = 'https://api.github.com/users/jaredsburrows';
const STACK_OVERFLOW = 'https://api.stackexchange.com/2.3/users/950427?site=stackoverflow';

/** Both counts, or a throw: a half-refreshed or zeroed page is worse than a stale one. */
export const fetchStats = async (fetchJson: Fetch): Promise<Stats> => {
  const count = async (url: string, pick: (body: any) => unknown): Promise<number> => {
    const response = await fetchJson(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const value = pick(await response.json());
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new Error(`${url} returned ${JSON.stringify(value)} where a count was expected`);
    }
    return value;
  };
  return {
    followers: await count(GITHUB, (body) => body?.followers),
    reputation: await count(STACK_OVERFLOW, (body) => body?.items?.[0]?.reputation),
  };
};

/** index.html with both counts replaced, worded and formatted as home.ts does. */
export const withStats = (html: string, { followers, reputation }: Stats): string => {
  let result = html;
  for (const [id, text] of [
    ['gh-followers', `${followers.toLocaleString('en-US')} followers on GitHub`],
    ['so-rep', `${reputation.toLocaleString('en-US')} rep on Stack Overflow`],
  ]) {
    const open = `<span id="${id}">`;
    const start = result.indexOf(open);
    const end = result.indexOf('</span>', start);
    if (start === -1 || end === -1) throw new Error(`index.html has no ${open}`);
    result = result.slice(0, start + open.length) + text + result.slice(end);
  }
  return result;
};

if (import.meta.main) {
  const file = fileURLToPath(new URL('../index.html', import.meta.url));
  const html = fs.readFileSync(file, 'utf8');
  const stats = await fetchStats(fetch);
  const updated = withStats(html, stats);
  if (updated !== html) fs.writeFileSync(file, updated);
  console.log(`${updated === html ? 'index.html is already current' : 'index.html updated'}: ${stats.followers} followers, ${stats.reputation} reputation`);
}
