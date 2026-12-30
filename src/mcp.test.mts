// Unit tests for src/mcp.mts — the MCP server at POST /mcp. A deploy cannot tell
// you any of this is right: the endpoint answers only machines, and a protocol
// mistake looks exactly like a working site. The cases below are the contract.
//
// Run: node --test src/mcp.test.mts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { talkId, loadTalks, TOOLS, callTool, talkSummary, decodeHeaderValue, dispatch, handleMcp, readBodyWithin,
         PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from './mcp.mts';
import type { ToolResult, TalkSummary, TalkDetail, Env, RpcError } from './mcp.mts';

/**
 * A protocol payload, as a test reads one.
 *
 * The server types these precisely — `Dispatched`, `ToolResult`, `unknown` off
 * the wire — because it must not assume what it was handed. A test is the other
 * side of that: it knows exactly which message it just sent and what should come
 * back, so every member read is deliberate. This alias holds the one `any` that
 * buys it, in one named place, rather than scattering thirty casts through the
 * assertions and burying what each one is actually checking.
 */
type Payload = Record<string, any>;

const TALKS = [
  { date: '2017-11-08', title: 'The Road to Single Dex', where: 'GDG SF Meetup',
    location: 'San Francisco, CA, USA', link: 'https://example.invalid/a',
    speakerdeck: '0ed2bc571973430abe73af6c1d82e7cf', description: ['One.', 'Two.'] },
  { date: '2017-11-05', title: 'Make Your Build Great Again', where: 'Droidcon',
    location: 'New York, NY, USA', link: 'https://example.invalid/b',
    speakerdeck: '4206b3835eb141ba84cb91cb95cef7f6', youtube: 'rvwAlbtbtmM',
    description: ['Three.'] },
  { date: '2017-06-22', title: 'The Road to Single Dex', where: 'Gradle Summit',
    location: 'Palo Alto, CA, USA', link: 'https://example.invalid/c',
    speakerdeck: 'f87003a516e24a9fb11fcc119e535450', youtube: 'ZmI-NZ1akow',
    description: ['Four.'] },
];

/** A stand-in for the `assets` binding, serving only /api/talks.json. */
const stubAssets = (talks = TALKS) => ({
  ASSETS: {
    async fetch() {
      return new Response(JSON.stringify({ talks }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  },
});

test('the server identity is the one the card claims', () => {
  assert.equal(PROTOCOL_VERSION, '2026-07-28');
  assert.equal(SERVER_NAME, 'jaredsburrows.com/talks');
  assert.equal(SERVER_VERSION, '1.0.0');
  assert.match(SERVER_NAME, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/,
    'the SEP-2127 schema requires reverse-DNS with exactly one slash');
});

test('talkId is unique even when two talks share a title', () => {
  const ids = TALKS.map(talkId);
  assert.deepEqual(ids, [
    '2017-11-08-the-road-to-single-dex',
    '2017-11-05-make-your-build-great-again',
    '2017-06-22-the-road-to-single-dex',
  ]);
  assert.equal(new Set(ids).size, ids.length,
    'two talks share the title "The Road to Single Dex" — the date is what separates them');
});

test('talkId slugs punctuation and case away', () => {
  assert.equal(talkId({ date: '2020-01-02', title: "Gradle: What's New?!" }),
    '2020-01-02-gradle-what-s-new');
});

test('loadTalks returns the talks array from the asset', async () => {
  const talks = await loadTalks(stubAssets());
  assert.equal(talks.length, 3);
  assert.equal(talks[0].title, 'The Road to Single Dex');
});

// `structuredContent` is typed Record<string, unknown> — the honest type for a
// payload whose shape depends on which tool ran — so reading a member off it is
// a type error until something narrows it. These two say which tool's answer a
// given assertion expects, and a wrong guess fails the type check rather than
// the assertion, which is the earlier and clearer failure.
// `as unknown as` is required for the second: TypeScript refuses a direct cast
// from Record<string, unknown> to an interface it shares no members with.
const listed = (result: ToolResult) => result.structuredContent as { talks: TalkSummary[] };
const detailed = (result: ToolResult) => result.structuredContent as unknown as TalkDetail;

test('exactly two tools are exposed, and both are well-formed', () => {
  assert.deepEqual(TOOLS.map((tool) => tool.name), ['list_talks', 'get_talk']);
  for (const tool of TOOLS) {
    assert.ok(tool.description.length > 0, `${tool.name} needs a description`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false,
      `${tool.name} must reject unknown arguments rather than ignore them`);
  }
  assert.deepEqual(TOOLS[1].inputSchema.required, ['id']);
});

test('talkSummary carries the links in the same shape the site uses', () => {
  const summary = talkSummary(TALKS[1]);
  assert.equal(summary.id, '2017-11-05-make-your-build-great-again');
  assert.equal(summary.slides, 'https://speakerdeck.com/player/4206b3835eb141ba84cb91cb95cef7f6');
  assert.equal(summary.video, 'https://www.youtube.com/watch?v=rvwAlbtbtmM');
  assert.equal('description' in summary, false, 'the summary is the compact form');
});

test('talkSummary omits links a talk does not have', () => {
  const summary = talkSummary(TALKS[0]);
  assert.equal('video' in summary, false, 'the GDG talk has no youtube id — omit, never null');
});

test('list_talks returns every talk, newest first', async () => {
  const result = await callTool('list_talks', {}, stubAssets());
  assert.equal(result.isError, undefined);
  assert.equal(listed(result).talks.length, 3);
  assert.equal(listed(result).talks[0].date, '2017-11-08');
});

test('list_talks filters by year', async () => {
  const result = await callTool('list_talks', { year: 2016 }, stubAssets());
  assert.deepEqual(listed(result).talks, []);
  const all = await callTool('list_talks', { year: 2017 }, stubAssets());
  assert.equal(listed(all).talks.length, 3);
});

test('get_talk returns the full record including the abstract', async () => {
  const result = await callTool('get_talk',
    { id: '2017-06-22-the-road-to-single-dex' }, stubAssets());
  assert.equal(result.isError, undefined);
  assert.equal(detailed(result).where, 'Gradle Summit');
  assert.deepEqual(detailed(result).description, ['Four.']);
});

test('get_talk distinguishes the two talks that share a title', async () => {
  const sf = await callTool('get_talk', { id: '2017-11-08-the-road-to-single-dex' }, stubAssets());
  const summit = await callTool('get_talk', { id: '2017-06-22-the-road-to-single-dex' }, stubAssets());
  assert.equal(detailed(sf).where, 'GDG SF Meetup');
  assert.equal(detailed(summit).where, 'Gradle Summit');
  // Each was given from its own deck, under the same title.
  assert.equal(detailed(sf).slides, 'https://speakerdeck.com/player/0ed2bc571973430abe73af6c1d82e7cf');
  assert.equal(detailed(summit).slides, 'https://speakerdeck.com/player/f87003a516e24a9fb11fcc119e535450');
});

test('get_talk with an unknown id is a tool error, not a protocol error', async () => {
  const result = await callTool('get_talk', { id: 'nope' }, stubAssets());
  assert.equal(result.isError, true, 'the call was well-formed; the answer is "no such talk"');
  assert.match(result.content[0].text, /2017-11-08-the-road-to-single-dex/,
    'an unknown id should list the valid ones rather than just refusing');
});

test('an unknown tool name is a tool error naming the real tools', async () => {
  const result = await callTool('search_talks', {}, stubAssets());
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /list_talks/);
});

test('decodeHeaderValue passes plain ASCII through untouched', () => {
  assert.equal(decodeHeaderValue('get_talk'), 'get_talk');
  assert.equal(decodeHeaderValue('tools/call'), 'tools/call');
});

test('decodeHeaderValue decodes the base64 sentinel', () => {
  assert.equal(decodeHeaderValue('=?base64?SGVsbG8sIOS4lueVjA==?='), 'Hello, 世界');
});

test('decodeHeaderValue refuses undecodable sentinel values', () => {
  assert.equal(decodeHeaderValue('=?base64?not valid base64!?='), null,
    'returning the raw string would let a broken header match the body by accident');
});

/**
 * `dispatch` returns one arm of a union, so `const { result } = ...` is
 * `Record<string, unknown> | undefined` and every read off it is an error.
 * These assert which arm came back — and a wrong arm fails with the *other*
 * arm's contents in the message, which is the thing you want to see when a test
 * that expected a result got an error instead.
 */
const resultOf = async (message: unknown, env: Env): Promise<Payload> => {
  const answer = await dispatch(message, env);
  assert.ok(answer.result, `expected a result, got error ${JSON.stringify(answer.error)}`);
  return answer.result;
};

const errorOf = async (message: unknown, env: Env): Promise<RpcError> => {
  const answer = await dispatch(message, env);
  assert.ok(answer.error, `expected an error, got result ${JSON.stringify(answer.result)}`);
  return answer.error;
};

/** A well-formed request body for the modern revision. */
const rpc = (method: string, params: Payload = {}): Payload => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params: {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
});

test('server/discover reports the version, capabilities and identity', async () => {
  const result = await resultOf(rpc('server/discover'), stubAssets());
  assert.equal(result.resultType, 'complete', 'every result must carry a resultType');
  assert.deepEqual(result.supportedVersions, [PROTOCOL_VERSION]);
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.deepEqual(result._meta['io.modelcontextprotocol/serverInfo'],
    { name: SERVER_NAME, version: SERVER_VERSION });
  assert.ok(result.instructions.length > 0);
});

test('tools/list returns exactly the two tools', async () => {
  const result = await resultOf(rpc('tools/list'), stubAssets());
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(result.tools.map((tool: Payload) => tool.name), ['list_talks', 'get_talk']);
});

test('tools/call runs the tool', async () => {
  const result = await resultOf(
    rpc('tools/call', { name: 'list_talks', arguments: {} }), stubAssets());
  assert.equal(result.resultType, 'complete');
  // The tool result is spread into the RPC result, so structuredContent is here.
  assert.equal(result.structuredContent.talks.length, 3);
});

test('a missing protocolVersion in _meta is invalid params', async () => {
  const error = await errorOf({
    jsonrpc: '2.0', id: 1, method: 'tools/list',
    params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } },
  }, stubAssets());
  assert.equal(error.code, -32602);
});

test('a missing clientCapabilities in _meta is invalid params', async () => {
  const error = await errorOf({
    jsonrpc: '2.0', id: 1, method: 'tools/list',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION } },
  }, stubAssets());
  assert.equal(error.code, -32602,
    'clientCapabilities is required on every request in this revision, not optional');
});

test('an unsupported protocol version lists what is supported', async () => {
  const message = rpc('tools/list');
  message.params._meta['io.modelcontextprotocol/protocolVersion'] = '2025-06-18';
  const error = await errorOf(message, stubAssets());
  assert.equal(error.code, -32022);
  assert.deepEqual((error.data as Payload).supported, [PROTOCOL_VERSION]);
});

test('an unknown method is method not found', async () => {
  const error = await errorOf(rpc('prompts/list'), stubAssets());
  assert.equal(error.code, -32601);
});

test('a legacy initialize is rejected as an unknown method, not honoured', async () => {
  const error = await errorOf(rpc('initialize'), stubAssets());
  assert.equal(error.code, -32601,
    'this server implements 2026-07-28 only — there is no handshake to answer');
});

test('a non-2.0 jsonrpc field is an invalid request', async () => {
  const message = rpc('tools/list');
  message.jsonrpc = '1.0';
  const error = await errorOf(message, stubAssets());
  assert.equal(error.code, -32600);
});

test('a null id is an invalid request', async () => {
  const message = rpc('tools/list');
  message.id = null;
  const error = await errorOf(message, stubAssets());
  assert.equal(error.code, -32600, 'MCP forbids a null id, unlike base JSON-RPC');
});

/** Overrides a case needs: extra or replacement headers, or a raw unparsed body. */
interface PostOptions {
  headers?: Record<string, string>;
  /** Sent verbatim instead of JSON.stringify(body) — for malformed-body cases. */
  raw?: string;
}

/** POSTs a body with the headers this revision requires. */
const post = (body: Payload | null, { headers = {}, raw }: PostOptions = {}): Request =>
  new Request('https://jaredsburrows.com/mcp', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'mcp-protocol-version': PROTOCOL_VERSION,
    'mcp-method': body?.method ?? 'tools/list',
    ...(body?.method === 'tools/call' ? { 'mcp-name': body.params.name } : {}),
    ...headers,
  },
  body: raw ?? JSON.stringify(body),
});

test('a well-formed tools/list is 200 application/json', async () => {
  const response = await handleMcp(post(rpc('tools/list')), stubAssets());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const body = (await response.json()) as Payload;
  assert.equal(body.id, 1);
  assert.equal(body.result.tools.length, 2);
});

test('an unknown method is 404, which is how a client spots a modern server', async () => {
  const response = await handleMcp(post(rpc('prompts/list')), stubAssets());
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as Payload).error.code, -32601);
});

test('an unsupported version is 400 and lists what is supported', async () => {
  const message = rpc('tools/list');
  message.params._meta['io.modelcontextprotocol/protocolVersion'] = '2025-06-18';
  const response = await handleMcp(
    post(message, { headers: { 'mcp-protocol-version': '2025-06-18' } }), stubAssets());
  assert.equal(response.status, 400);
  const body = (await response.json()) as Payload;
  assert.equal(body.error.code, -32022);
  assert.deepEqual(body.error.data.supported, [PROTOCOL_VERSION]);
});

test('a MCP-Protocol-Version header that disagrees with the body is a header mismatch', async () => {
  const response = await handleMcp(
    post(rpc('tools/list'), { headers: { 'mcp-protocol-version': '2025-11-25' } }), stubAssets());
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Payload).error.code, -32020);
});

test('a missing MCP-Protocol-Version header is a header mismatch', async () => {
  const request = post(rpc('tools/list'));
  request.headers.delete('mcp-protocol-version');
  const response = await handleMcp(request, stubAssets());
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Payload).error.code, -32020);
});

test('an Mcp-Method header that disagrees with the body is a header mismatch', async () => {
  const response = await handleMcp(
    post(rpc('tools/list'), { headers: { 'mcp-method': 'tools/call' } }), stubAssets());
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Payload).error.code, -32020);
});

test('tools/call requires an Mcp-Name header matching params.name', async () => {
  const body = rpc('tools/call', { name: 'list_talks', arguments: {} });
  const response = await handleMcp(
    post(body, { headers: { 'mcp-name': 'get_talk' } }), stubAssets());
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Payload).error.code, -32020);
});

test('a base64-encoded Mcp-Name is decoded before it is compared', async () => {
  const body = rpc('tools/call', { name: 'list_talks', arguments: {} });
  const encoded = `=?base64?${Buffer.from('list_talks', 'utf8').toString('base64')}?=`;
  const response = await handleMcp(post(body, { headers: { 'mcp-name': encoded } }), stubAssets());
  assert.equal(response.status, 200, 'the sentinel form is legal and must not be compared raw');
});

test('a notification is 202 with no body', async () => {
  const notification = {
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  };
  const response = await handleMcp(
    post(notification, { headers: { 'mcp-method': 'notifications/progress' } }), stubAssets());
  assert.equal(response.status, 202);
  assert.equal(await response.text(), '');
});

test('GET and DELETE are 405 — this revision has no GET stream and no sessions', async () => {
  for (const method of ['GET', 'DELETE']) {
    const response = await handleMcp(
      new Request('https://jaredsburrows.com/mcp', { method }), stubAssets());
    assert.equal(response.status, 405, `${method} should not be allowed`);
    assert.match(response.headers.get('allow') ?? '', /POST/);
  }
});

test('OPTIONS is a CORS preflight a browser agent can use', async () => {
  const response = await handleMcp(
    new Request('https://jaredsburrows.com/mcp', { method: 'OPTIONS' }), stubAssets());
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.match(response.headers.get('access-control-allow-headers') ?? '', /mcp-protocol-version/i);
});

test('Mcp-Session-Id and Last-Event-ID are ignored, and no session is minted', async () => {
  const response = await handleMcp(post(rpc('tools/list'), {
    headers: { 'mcp-session-id': 'abc', 'last-event-id': '7' },
  }), stubAssets());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null,
    'echoing a session id would tell a legacy client this server keeps state');
});

test('a non-JSON content type is refused before the body is parsed', async () => {
  const response = await handleMcp(
    post(rpc('tools/list'), { headers: { 'content-type': 'text/plain' } }), stubAssets());
  assert.equal(response.status, 415);
});

test('an oversized body is refused before it is parsed', async () => {
  const response = await handleMcp(post(null, {
    raw: JSON.stringify({ padding: 'x'.repeat(70000) }),
    headers: { 'mcp-method': 'tools/list' },
  }), stubAssets());
  assert.equal(response.status, 413);
});

/**
 * A body that yields 1 KiB chunks for as long as anyone reads it, and records
 * how far it was read. Endless on purpose: a handler that buffered it would
 * never return, so a passing test proves the read stopped.
 */
const endlessBody = () => {
  const probe = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      probe.pulls += 1;
      controller.enqueue(new Uint8Array(1024).fill(0x20));
    },
    cancel() {
      probe.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, probe };
};

const postStream = (stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request =>
  new Request('https://jaredsburrows.com/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': PROTOCOL_VERSION,
      'mcp-method': 'tools/list',
      ...headers,
    },
    body: stream,
    duplex: 'half',
  });

test('a declared Content-Length over the cap is refused without reading the body', async () => {
  const { stream, probe } = endlessBody();
  const response = await handleMcp(postStream(stream, { 'content-length': '65537' }), stubAssets());
  assert.equal(response.status, 413);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const payload = (await response.json()) as Payload;
  assert.equal(payload.error.code, -32600);
  assert.equal('id' in payload, false);
  assert.equal(probe.pulls, 0, 'the header alone decides; no byte of the body is read');
});

test('a chunked body past the cap is cancelled as it streams, not buffered', async () => {
  const { stream, probe } = endlessBody();
  const response = await handleMcp(postStream(stream), stubAssets());
  assert.equal(response.status, 413);
  assert.equal(((await response.json()) as Payload).error.code, -32600);
  assert.equal(probe.cancelled, true);
  assert.equal(probe.pulls, 65, '64 chunks fill the cap exactly; the 65th crosses it');
});

test('a body of exactly the cap is accepted', async () => {
  const base = JSON.stringify({ ...rpc('tools/list'), padding: '' });
  const raw = JSON.stringify({ ...rpc('tools/list'), padding: ' '.repeat(65536 - base.length) });
  assert.equal(new TextEncoder().encode(raw).length, 65536);
  const response = await handleMcp(post(null, {
    raw,
    headers: { 'mcp-method': 'tools/list', 'content-length': '65536' },
  }), stubAssets());
  assert.equal(response.status, 200);
});

test('readBodyWithin counts bytes, not characters', async () => {
  const request = (body: string) => new Request('https://jaredsburrows.com/mcp', { method: 'POST', body });
  // 32,769 two-byte characters: under the cap by length, 65,538 bytes on the wire.
  assert.equal(await readBodyWithin(request('\u00e9'.repeat(32769)), 65536), null);
  assert.equal(await readBodyWithin(request('\u00e9'.repeat(32768)), 65536), '\u00e9'.repeat(32768));
  assert.equal(await readBodyWithin(new Request('https://jaredsburrows.com/mcp', { method: 'POST' }), 65536), '');
});

/** A body delivered as exactly these chunks, recording whether it was cancelled or read at all. */
const chunkedBody = (chunks: Uint8Array[], headers: Record<string, string> = {}) => {
  const probe = { pulls: 0, cancelled: false };
  let next = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      probe.pulls += 1;
      if (next < chunks.length) controller.enqueue(chunks[next++]);
      else controller.close();
    },
    cancel() {
      probe.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const request = new Request('https://jaredsburrows.com/mcp', { method: 'POST', headers, body: stream, duplex: 'half' });
  return { request, probe };
};

test('readBodyWithin decodes a character split across chunks', async () => {
  // A 3-byte and a 4-byte character: every cut point lands inside one of them somewhere.
  const text = 'a\u20acb\u{1d11e}c';
  const bytes = new TextEncoder().encode(text);
  for (let cut = 1; cut < bytes.length; cut++) {
    const { request } = chunkedBody([bytes.slice(0, cut), bytes.slice(cut)]);
    assert.equal(await readBodyWithin(request, 100), text, `cut at byte ${cut}`);
  }
  const { request } = chunkedBody([...bytes].map((byte) => new Uint8Array([byte])));
  assert.equal(await readBodyWithin(request, 100), text, 'one byte per chunk');
});

test('readBodyWithin ignores a malformed Content-Length and reads the body', async () => {
  for (const value of ['-5', 'abc', '', '12.5', '+4', '1e9']) {
    const request = new Request('https://jaredsburrows.com/mcp', {
      method: 'POST', body: 'hello', headers: { 'content-length': value },
    });
    assert.equal(await readBodyWithin(request, 10), 'hello', `content-length ${JSON.stringify(value)}`);
  }
});

test('readBodyWithin still caps a body whose Content-Length understates it', async () => {
  const { request, probe } = chunkedBody([new Uint8Array(20).fill(0x41)], { 'content-length': '1' });
  assert.equal(await readBodyWithin(request, 10), null);
  assert.equal(probe.cancelled, true);
});

test('readBodyWithin refuses a Content-Length too large for a safe integer without reading', async () => {
  const { request, probe } = chunkedBody([new Uint8Array(1).fill(0x41)], { 'content-length': '9'.repeat(40) });
  assert.equal(await readBodyWithin(request, 10), null);
  assert.equal(probe.pulls, 0);
});

test('a malformed body is a parse error', async () => {
  const response = await handleMcp(
    post(null, { raw: '{not json', headers: { 'mcp-method': 'tools/list' } }), stubAssets());
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Payload).error.code, -32700);
});

test('a JSON-RPC batch is refused — this revision has no batching', async () => {
  const response = await handleMcp(
    post(null, { raw: JSON.stringify([rpc('tools/list')]), headers: { 'mcp-method': 'tools/list' } }),
    stubAssets());
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Payload).error.code, -32600);
});
