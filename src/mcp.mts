// The MCP (Model Context Protocol) server at POST /mcp.
//
// It implements only revision 2026-07-28, which has no handshake, sessions or
// GET stream: every request carries its protocol version in `params._meta`.
// Clients on older revisions get an UnsupportedProtocolVersion error.
// validate-site.ts checks that the server card matches the constants below.
//
// Spec: https://modelcontextprotocol.io/specification/2026-07-28

/** The only protocol revision this server implements. */
export const PROTOCOL_VERSION = '2026-07-28';

/** Reverse-DNS server name, one slash, as the SEP-2127 card schema requires. */
export const SERVER_NAME = 'jaredsburrows.com/talks';

/** Also in the server card. validate-site.ts checks that the two match. */
export const SERVER_VERSION = '1.0.0';

const TALKS_ASSET = '/api/talks.json';

type Identifiable = Pick<Talk, 'date' | 'title'>;

/**
 * A talk's id: its date, then a slug of its title. The date is needed because
 * the same talk was given at two events under one title.
 */
export function talkId(talk: Identifiable): string {
  const slug = talk.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${talk.date}-${slug}`;
}

/** The asset binding from wrangler.jsonc. */
export interface Env {
  ASSETS: { fetch: (input: Request | URL | string) => Promise<Response> };
}

/** Reads the talks from api/talks.json, the same file the public API serves. */
export async function loadTalks(env: Env): Promise<Talk[]> {
  const response = await env.ASSETS.fetch(new URL(TALKS_ASSET, 'https://jaredsburrows.com'));
  if (!response.ok) throw new Error(`${TALKS_ASSET} is unavailable (${response.status})`);
  // validate-site.ts checks that the file matches static/js/talks.js.
  const data = (await response.json()) as { talks?: Talk[] };
  return Array.isArray(data.talks) ? data.talks : [];
}
/** A talk without its abstract. Members the talk has no value for are left out. */
export interface TalkSummary {
  id: string;
  date: string;
  title: string;
  where: string;
  location?: string;
  link?: string;
  /** Speaker Deck player URL. */
  slides?: string;
  /** YouTube watch URL. */
  video?: string;
}

export interface TalkDetail extends TalkSummary {
  description: string[];
}

/** Builds the summary, with the same links the homepage uses. */
export function talkSummary(talk: Talk): TalkSummary {
  return {
    id: talkId(talk),
    date: talk.date,
    title: talk.title,
    where: talk.where,
    location: talk.location,
    ...(talk.link ? { link: talk.link } : {}),
    ...(talk.speakerdeck ? { slides: `https://speakerdeck.com/player/${talk.speakerdeck}` } : {}),
    ...(talk.youtube ? { video: `https://www.youtube.com/watch?v=${talk.youtube}` } : {}),
  };
}

export function talkDetail(talk: Talk): TalkDetail {
  return { ...talkSummary(talk), description: talk.description ?? [] };
}

/**
 * The tools this server has. validate-site.ts checks that the card lists the
 * same ones. `additionalProperties: false` tells clients that a misspelled
 * argument is not valid.
 */
export const TOOLS = [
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
  },
];

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

/** A tool result: the same answer as text for a model and as data for a client. */
const toolResult = (structured: object): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
  // An interface has no index signature, so TypeScript needs the cast.
  structuredContent: structured as Record<string, unknown>,
});

/**
 * An answer that says the tool could not help, for example an unknown id. It is
 * not a JSON-RPC error, because the request itself was valid and a retry would
 * not change anything.
 */
const toolError = (message: string): ToolResult => ({
  content: [{ type: 'text', text: message }],
  structuredContent: { error: message },
  isError: true,
});

/** Runs one tool. `args` comes straight from the request and is not validated. */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
): Promise<ToolResult> {
  const known = TOOLS.map((tool) => tool.name);
  if (!known.includes(name)) {
    return toolError(`No tool named ${JSON.stringify(name)}. This server exposes: ${known.join(', ')}.`);
  }

  const talks = await loadTalks(env);

  if (name === 'list_talks') {
    const year = args.year;
    const matching = year === undefined
      ? talks
      : talks.filter((talk) => Number(talk.date.slice(0, 4)) === Number(year));
    return toolResult({ talks: matching.map(talkSummary) });
  }

  const wanted = String(args.id ?? '');
  const talk = talks.find((candidate) => talkId(candidate) === wanted);
  if (!talk) {
    return toolError(`No talk with id ${JSON.stringify(wanted)}. Valid ids: ${talks.map(talkId).join(', ')}.`);
  }
  return toolResult(talkDetail(talk));
}
const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

// JSON-RPC's own codes, then the MCP ones. The spec reserves -32020 to -32099,
// so do not make up codes in that range.
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Fields that every result carries. */
const COMPLETE = {
  resultType: 'complete',
  _meta: { [META_SERVER_INFO]: { name: SERVER_NAME, version: SERVER_VERSION } },
};

/**
 * Decodes the `=?base64?...?=` form used for header values that are not plain
 * ASCII. Returns null if the header is missing or cannot be decoded, so that a
 * broken header can never match the body.
 */
export function decodeHeaderValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const match = /^=\?base64\?(.*)\?=$/s.exec(value);
  if (!match) return value;
  try {
    const binary = atob(match[1]);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type Dispatched =
  | { result: Record<string, unknown>; error?: undefined }
  | { error: RpcError; result?: undefined };

const errorResponse = (code: number, message: string, data?: unknown): Dispatched => ({
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

/** Answers one parsed JSON-RPC message. handleMcp takes care of HTTP. */
export async function dispatch(message: unknown, env: Env): Promise<Dispatched> {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    // This includes arrays: the revision has no JSON-RPC batching.
    return errorResponse(INVALID_REQUEST, 'Expected a single JSON-RPC 2.0 request object.');
  }
  const request = message as Record<string, unknown>;

  if (request.jsonrpc !== '2.0') {
    return errorResponse(INVALID_REQUEST, 'The jsonrpc field must be exactly "2.0".');
  }
  if (typeof request.method !== 'string') {
    return errorResponse(INVALID_REQUEST, 'The method field must be a string.');
  }
  // Base JSON-RPC allows a null id, but MCP does not.
  if ('id' in request && request.id === null) {
    return errorResponse(INVALID_REQUEST, 'A request id must not be null.');
  }

  const params = (request.params ?? {}) as Record<string, unknown>;
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  const version = meta[META_PROTOCOL_VERSION];
  if (typeof version !== 'string') {
    return errorResponse(INVALID_PARAMS,
      `Every request must carry params._meta["${META_PROTOCOL_VERSION}"].`);
  }
  if (meta[META_CLIENT_CAPABILITIES] === undefined) {
    return errorResponse(INVALID_PARAMS,
      `Every request must carry params._meta["${META_CLIENT_CAPABILITIES}"].`);
  }
  if (version !== PROTOCOL_VERSION) {
    return errorResponse(UNSUPPORTED_PROTOCOL_VERSION,
      `This server implements MCP ${PROTOCOL_VERSION} only.`,
      { supported: [PROTOCOL_VERSION] });
  }

  switch (request.method) {
    case 'server/discover':
      return {
        result: {
          ...COMPLETE,
          supportedVersions: [PROTOCOL_VERSION],
          capabilities: { tools: {} },
          instructions: "Read-only access to Jared Burrows' conference talks. Call list_talks for the catalogue, then get_talk with an id for one talk in full.",
        },
      };
    case 'tools/list':
      return { result: { ...COMPLETE, tools: TOOLS } };
    case 'tools/call': {
      const name = params.name;
      if (typeof name !== 'string') {
        return errorResponse(INVALID_PARAMS, 'tools/call requires a string params.name.');
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      return { result: { ...COMPLETE, ...(await callTool(name, args, env)) } };
    }
    default:
      return errorResponse(METHOD_NOT_FOUND, `This server does not implement ${request.method}.`);
  }
}
const PARSE_ERROR = -32700;

/** The largest request body accepted, in bytes. Limits what one POST can cost. */
const MAX_BODY_BYTES = 65536;

/**
 * Reads the request body as UTF-8, or returns null if it is over `limit` bytes.
 *
 * `request.text()` would buffer the whole body first, and Cloudflare allows
 * 100 MB or more while a Worker has 128 MB of memory. So the size is checked
 * from Content-Length, then counted while reading, because that header can be
 * missing or wrong.
 */
export async function readBodyWithin(request: Request, limit: number): Promise<string | null> {
  const declared = request.headers.get('content-length')?.trim();
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > limit) return null;
  if (request.body === null) return '';

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * CORS headers for every response. The MCP spec says to validate `Origin`, which
 * protects local servers from DNS rebinding. Here every origin is valid: the
 * data is public and there are no credentials or sessions.
 */
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
  'access-control-max-age': '86400',
};

/** A JSON-RPC id, or undefined when it could not be read. */
type RpcId = string | number | undefined;

const json = (body: object, status: number): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...CORS_HEADERS },
});

const rpcError = (
  id: RpcId,
  code: number,
  message: string,
  status: number,
  data?: unknown,
): Response => json({
  jsonrpc: '2.0',
  ...(id === undefined ? {} : { id }),
  error: { code, message, ...(data === undefined ? {} : { data }) },
}, status);

/**
 * The HTTP status for each error code. An unknown method must be a 404 with a
 * JSON-RPC body: that is how clients recognize a server on this revision.
 */
const STATUS_FOR: Record<number, number> = {
  [METHOD_NOT_FOUND]: 404,
  [INVALID_REQUEST]: 400,
  [INVALID_PARAMS]: 400,
  [HEADER_MISMATCH]: 400,
  [UNSUPPORTED_PROTOCOL_VERSION]: 400,
  [PARSE_ERROR]: 400,
};

/** Serves `POST /mcp`. */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS, allow: 'POST, OPTIONS' } });
  }
  // Older revisions used GET and DELETE for streams and sessions.
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...CORS_HEADERS, allow: 'POST, OPTIONS' } });
  }

  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(contentType)) {
    return rpcError(undefined, INVALID_REQUEST, 'The MCP endpoint accepts application/json only.', 415);
  }

  const body = await readBodyWithin(request, MAX_BODY_BYTES);
  if (body === null) {
    return rpcError(undefined, INVALID_REQUEST, `Request bodies are limited to ${MAX_BODY_BYTES} bytes.`, 413);
  }

  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return rpcError(undefined, PARSE_ERROR, `The request body is not valid JSON: ${reason}`, 400);
  }

  // Errors repeat the id, so it is read before the message is validated. An id
  // of any other type is left out.
  const rawId = message !== null && typeof message === 'object' && !Array.isArray(message)
    ? (message as Record<string, unknown>).id
    : undefined;
  const id: RpcId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined;

  // A proxy may route on the headers while this server acts on the body, so the
  // two must agree.
  const mismatch = headerMismatch(request, message);
  if (mismatch) return rpcError(id, HEADER_MISMATCH, mismatch, 400);

  // A notification has no id and gets no body.
  const isNotification = message !== null && typeof message === 'object'
    && !Array.isArray(message) && !('id' in message);
  if (isNotification) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  const answer = await dispatch(message, env);
  if (answer.error) {
    return rpcError(id, answer.error.code, answer.error.message,
      STATUS_FOR[answer.error.code] ?? 400, answer.error.data);
  }
  return json({ jsonrpc: '2.0', id, result: answer.result }, 200);
}

/** Why the headers disagree with the body, or null if they agree. */
function headerMismatch(request: Request, message: unknown): string | null {
  const body = (message !== null && typeof message === 'object' && !Array.isArray(message)
    ? message
    : {}) as Record<string, unknown>;
  const params = (body.params ?? {}) as Record<string, unknown>;
  const meta = (params._meta ?? {}) as Record<string, unknown>;

  const version = decodeHeaderValue(request.headers.get('mcp-protocol-version'));
  if (version === null) {
    return 'Every POST must carry an MCP-Protocol-Version header.';
  }
  const bodyVersion = meta[META_PROTOCOL_VERSION];
  if (typeof bodyVersion === 'string' && bodyVersion !== version) {
    return `MCP-Protocol-Version header ${JSON.stringify(version)} does not match the body's ${JSON.stringify(bodyVersion)}.`;
  }

  const method = decodeHeaderValue(request.headers.get('mcp-method'));
  if (method === null) return 'Every POST must carry an Mcp-Method header.';
  if (typeof body.method === 'string' && body.method !== method) {
    return `Mcp-Method header ${JSON.stringify(method)} does not match the body's ${JSON.stringify(body.method)}.`;
  }

  if (body.method === 'tools/call') {
    const name = decodeHeaderValue(request.headers.get('mcp-name'));
    if (name === null) return 'tools/call must carry an Mcp-Name header.';
    if (typeof params.name === 'string' && params.name !== name) {
      return `Mcp-Name header ${JSON.stringify(name)} does not match the body's ${JSON.stringify(params.name)}.`;
    }
  }
  return null;
}
