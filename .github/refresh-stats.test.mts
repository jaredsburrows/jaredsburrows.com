// Unit tests for refresh-stats.mts. Nothing here touches the network.
// Run: node --test .github/refresh-stats.test.mts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { fetchStats, withStats } from './refresh-stats.mts';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

/** A `fetch` that answers each API with the given body, or a status. */
const answering = (github: unknown, stackOverflow: unknown) => async (url: string) => {
  const body = new URL(url).host === 'api.github.com' ? github : stackOverflow;
  return typeof body === 'number'
    ? { ok: false, status: body, json: async () => ({}) }
    : { ok: true, status: 200, json: async () => body };
};

test('fetchStats reads one count from each API', async () => {
  assert.deepEqual(await fetchStats(answering({ followers: 512 }, { items: [{ reputation: 56001 }] })),
    { followers: 512, reputation: 56001 });
});

// Any of these let through would bake "undefined" or 0 into the page.
test('fetchStats throws rather than return a count it did not get', async () => {
  const good = { items: [{ reputation: 56001 }] };
  await assert.rejects(fetchStats(answering(403, good)), /api\.github\.com.* answered 403/);
  await assert.rejects(fetchStats(answering({}, good)), /returned undefined/);
  await assert.rejects(fetchStats(answering({ followers: '512' }, good)), /returned "512"/);
  await assert.rejects(fetchStats(answering({ followers: 0 }, good)), /returned 0/);
  await assert.rejects(fetchStats(answering({ followers: 512 }, { items: [] })), /stackexchange.* returned undefined/);
});

test('withStats replaces the two counts in the real page and nothing else', () => {
  const updated = withStats(html, { followers: 1234567, reputation: 7654321 });
  assert.ok(updated.includes('<span id="gh-followers">1,234,567 followers on GitHub</span>'));
  assert.ok(updated.includes('<span id="so-rep">7,654,321 rep on Stack Overflow</span>'));
  const blank = (page: string) => page.replace(/[\d,]+ (?=followers on GitHub<|rep on Stack Overflow<)/g, '');
  assert.equal(blank(updated), blank(html));
});

test('withStats run twice with the same counts changes nothing', () => {
  const once = withStats(html, { followers: 512, reputation: 56001 });
  assert.equal(withStats(once, { followers: 512, reputation: 56001 }), once);
});

test('withStats throws when the page has lost a count', () => {
  assert.throws(() => withStats(html.replace('id="so-rep"', 'id="rep"'), { followers: 1, reputation: 1 }), /so-rep/);
});
