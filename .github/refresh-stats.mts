// Updates the GitHub and Stack Overflow counts in index.html, which show until
// home.js gets the live ones. Run `npm run refresh-stats` by hand and commit
// the diff.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Stats {
  followers: number;
  reputation: number;
}

/** The part of `fetch` this uses, so a test can replace it. */
type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

// The same requests as home.ts.
const GITHUB = 'https://api.github.com/users/jaredsburrows';
const STACK_OVERFLOW = 'https://api.stackexchange.com/2.3/users/950427?site=stackoverflow';

/**
 * Throws unless both counts are good: an old number is better than a wrong one.
 */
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

/** Words and formats the counts as home.ts does. */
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
