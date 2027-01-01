// The A2A (Agent2Agent) endpoint at POST /a2a, which
// /.well-known/agent-card.json points to. It implements A2A 1.0 over JSON-RPC
// and answers `SendMessage` from the same tools as the MCP server.
//
// Every answer is a single Message. There are no tasks, streams or push
// notifications, so those methods return the errors the spec defines for them.
// validate-site.ts checks that the card matches the constants below.
//
// Spec: https://a2a-protocol.org/latest/specification/

import { callTool, loadTalks, readBodyWithin, talkId } from './mcp.mts';
import type { Env } from './mcp.mts';

/** The path the card's `supportedInterfaces[0].url` names. */
export const A2A_PATH = '/a2a';

/** The only A2A revision implemented, Major.Minor as the spec requires. */
export const PROTOCOL_VERSION = '1.0';

/** The card's `version`. validate-site.ts checks that the two match. */
export const AGENT_VERSION = '1.0.0';

/** The card's skill ids, in the card's order. */
export const SKILL_IDS = ['list-talks', 'get-talk'] as const;

/** Media types this agent reads in a request and writes in a response. */
export const MEDIA_TYPES = ['text/plain', 'application/json'];

// JSON-RPC's own codes, then the A2A codes this server can emit (spec §5.4).
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const TASK_NOT_FOUND = -32001;
const PUSH_NOTIFICATION_NOT_SUPPORTED = -32003;
const UNSUPPORTED_OPERATION = -32004;
const CONTENT_TYPE_NOT_SUPPORTED = -32005;
const EXTENDED_CARD_NOT_CONFIGURED = -32007;
const VERSION_NOT_SUPPORTED = -32009;

/** The `google.rpc.ErrorInfo` reason the spec pairs with each A2A code. */
const REASON: Record<number, string> = {
  [TASK_NOT_FOUND]: 'TASK_NOT_FOUND',
  [PUSH_NOTIFICATION_NOT_SUPPORTED]: 'PUSH_NOTIFICATION_NOT_SUPPORTED',
  [UNSUPPORTED_OPERATION]: 'UNSUPPORTED_OPERATION',
  [CONTENT_TYPE_NOT_SUPPORTED]: 'CONTENT_TYPE_NOT_SUPPORTED',
  [EXTENDED_CARD_NOT_CONFIGURED]: 'EXTENDED_AGENT_CARD_NOT_CONFIGURED',
  [VERSION_NOT_SUPPORTED]: 'VERSION_NOT_SUPPORTED',
};

/** The largest request body accepted, in bytes. Limits what one POST can cost. */
const MAX_BODY_BYTES = 65536;

/** A year named in a text message, for list-talks. */
const YEAR = /\b(19|20)\d{2}\b/;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type Dispatched =
  | { result: Record<string, unknown>; error?: undefined }
  | { error: RpcError; result?: undefined };

/** Builds an error, with the ErrorInfo detail the spec asks for on A2A codes. */
const rpcErrorOf = (code: number, message: string): RpcError => {
  const reason = REASON[code];
  return {
    code,
    message,
    ...(reason ? { data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'a2a-protocol.org' }] } : {}),
  };
};

const failure = (code: number, message: string): Dispatched => ({ error: rpcErrorOf(code, message) });

/** One Part of a Message: exactly one of text, raw, url or data (spec §4.1.6). */
type Part = Record<string, unknown>;

/**
 * Picks the skill and its argument from a message, since A2A requests do not
 * name a skill. A data part with an `id` or a `year` decides first, then a talk
 * id in the text, then a year in the text. Anything else lists every talk.
 */
export function route(parts: readonly Part[], ids: readonly string[]): { skill: typeof SKILL_IDS[number]; args: Record<string, unknown> } {
  for (const part of parts) {
    const data = part.data;
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const fields = data as Record<string, unknown>;
      if (typeof fields.id === 'string') return { skill: 'get-talk', args: { id: fields.id } };
      if (Number.isInteger(fields.year)) return { skill: 'list-talks', args: { year: fields.year } };
    }
  }
  const text = parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('\n');
  const named = ids.find((id) => text.includes(id));
  if (named) return { skill: 'get-talk', args: { id: named } };
  const year = YEAR.exec(text);
  if (year) return { skill: 'list-talks', args: { year: Number(year[0]) } };
  return { skill: 'list-talks', args: {} };
}

const newId = (): string => crypto.randomUUID();

/**
 * Answers `SendMessage` with a sentence and the same answer as JSON. An unknown
 * talk id gets a normal reply that says so, not a JSON-RPC error.
 */
async function sendMessage(params: Record<string, unknown>, env: Env): Promise<Dispatched> {
  const message = params.message;
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return failure(INVALID_PARAMS, 'SendMessage requires params.message, a Message object.');
  }
  const { messageId, role, parts, contextId } = message as Record<string, unknown>;
  if (typeof messageId !== 'string' || messageId === '') {
    return failure(INVALID_PARAMS, 'params.message.messageId must be a non-empty string.');
  }
  if (role !== 'ROLE_USER') {
    return failure(INVALID_PARAMS, 'params.message.role must be "ROLE_USER".');
  }
  if (!Array.isArray(parts) || parts.length === 0
    || !parts.every((part) => part !== null && typeof part === 'object' && !Array.isArray(part))) {
    return failure(INVALID_PARAMS, 'params.message.parts must be a non-empty array of Part objects.');
  }

  const configuration = (params.configuration ?? {}) as Record<string, unknown>;
  const accepted = configuration.acceptedOutputModes;
  if (Array.isArray(accepted) && accepted.length > 0
    && !accepted.some((mode) => mode === '*/*' || MEDIA_TYPES.includes(String(mode)))) {
    return failure(CONTENT_TYPE_NOT_SUPPORTED,
      `This agent replies in ${MEDIA_TYPES.join(' and ')} only.`);
  }

  const ids = (await loadTalks(env)).map(talkId);
  const { skill, args } = route(parts as Part[], ids);
  const answer = await callTool(skill === 'get-talk' ? 'get_talk' : 'list_talks', args, env);
  const structured = answer.structuredContent;

  let summary: string;
  if (answer.isError) {
    summary = String(structured.error);
  } else if (skill === 'get-talk') {
    summary = `${String(structured.title)}, ${String(structured.where)}, ${String(structured.date)}.`;
  } else {
    const count = (structured.talks as unknown[]).length;
    const scope = args.year === undefined ? '' : ` in ${String(args.year)}`;
    summary = `${count} talk${count === 1 ? '' : 's'}${scope}, newest first.`;
  }

  return {
    result: {
      message: {
        messageId: newId(),
        // The spec requires a contextId on every reply: the client's, or a new one.
        contextId: typeof contextId === 'string' && contextId !== '' ? contextId : newId(),
        role: 'ROLE_AGENT',
        parts: [
          { text: summary, mediaType: 'text/plain' },
          { data: structured, mediaType: 'application/json' },
        ],
        metadata: { skill },
      },
    },
  };
}

/** Answers one parsed JSON-RPC request. handleA2a takes care of HTTP. */
export async function dispatch(body: unknown, env: Env): Promise<Dispatched> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return failure(INVALID_REQUEST, 'Expected a single JSON-RPC 2.0 request object.');
  }
  const request = body as Record<string, unknown>;
  if (request.jsonrpc !== '2.0') {
    return failure(INVALID_REQUEST, 'The jsonrpc field must be exactly "2.0".');
  }
  if (typeof request.method !== 'string') {
    return failure(INVALID_REQUEST, 'The method field must be a string.');
  }
  const params = request.params ?? {};
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return failure(INVALID_PARAMS, 'params must be an object.');
  }

  switch (request.method) {
    case 'SendMessage':
      return sendMessage(params as Record<string, unknown>, env);
    case 'SendStreamingMessage':
    case 'SubscribeToTask':
      return failure(UNSUPPORTED_OPERATION, 'This agent does not stream; call SendMessage.');
    case 'GetTask':
    case 'CancelTask':
      return failure(TASK_NOT_FOUND, 'This agent answers every message directly and never creates a task.');
    case 'ListTasks':
      return { result: { tasks: [], nextPageToken: '', pageSize: 0, totalSize: 0 } };
    case 'CreateTaskPushNotificationConfig':
    case 'GetTaskPushNotificationConfig':
    case 'ListTaskPushNotificationConfigs':
    case 'DeleteTaskPushNotificationConfig':
      return failure(PUSH_NOTIFICATION_NOT_SUPPORTED, 'This agent does not send push notifications.');
    case 'GetExtendedAgentCard':
      return failure(EXTENDED_CARD_NOT_CONFIGURED, 'There is no extended card; /.well-known/agent-card.json is the whole description.');
    default:
      return failure(METHOD_NOT_FOUND, `This agent does not implement ${request.method}.`);
  }
}

/** Any origin may call this: the data is public and there are no credentials. */
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, A2A-Version, A2A-Extensions',
  'access-control-max-age': '86400',
};

type RpcId = string | number | null;

const json = (body: object, status: number): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS_HEADERS },
});

/**
 * A JSON-RPC error. The status stays 200 unless the request was rejected before
 * parsing, because the spec maps errors to HTTP statuses only for HTTP+JSON.
 */
const rpcError = (id: RpcId, error: RpcError, status = 200): Response =>
  json({ jsonrpc: '2.0', id, error }, status);

/**
 * The A2A version a request asks for, from the header or the query. If it is
 * missing, the spec says to assume 0.3 (§3.6.2), which this server refuses.
 */
export function requestedVersion(request: Request): string {
  const header = request.headers.get('a2a-version');
  const value = (header ?? new URL(request.url).searchParams.get('A2A-Version') ?? '').trim();
  return value === '' ? '0.3' : value;
}

/** Serves `POST /a2a`, or returns null for any other path. */
export async function handleA2a(request: Request, env: Env): Promise<Response | null> {
  if (new URL(request.url).pathname !== A2A_PATH) return null;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS, allow: 'POST, OPTIONS' } });
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...CORS_HEADERS, allow: 'POST, OPTIONS' } });
  }
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) {
    return rpcError(null, { code: INVALID_REQUEST, message: 'The A2A endpoint accepts application/json only.' }, 415);
  }

  const text = await readBodyWithin(request, MAX_BODY_BYTES);
  if (text === null) {
    return rpcError(null, { code: INVALID_REQUEST, message: `Request bodies are limited to ${MAX_BODY_BYTES} bytes.` }, 413);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return rpcError(null, { code: PARSE_ERROR, message: `The request body is not valid JSON: ${reason}` });
  }

  const rawId = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).id
    : undefined;
  const id: RpcId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;

  const version = requestedVersion(request);
  if (version !== PROTOCOL_VERSION) {
    return rpcError(id, rpcErrorOf(VERSION_NOT_SUPPORTED,
      `This agent implements A2A ${PROTOCOL_VERSION} only; send A2A-Version: ${PROTOCOL_VERSION}.`));
  }

  const answer = await dispatch(body, env);
  if (answer.error) return rpcError(id, answer.error);
  return json({ jsonrpc: '2.0', id, result: answer.result }, 200);
}
