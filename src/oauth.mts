// The two OAuth endpoints named in /.well-known/oauth-authorization-server.
//
// Everything on this site is public and nothing here issues tokens. The
// metadata format has fields for both URLs, so both exist and refuse every
// request the way RFC 6749 describes. They hold no state and no secrets.
//
// Spec: https://www.rfc-editor.org/rfc/rfc6749

/** The page that explains why every request here is refused. */
export const AUTH_POLICY = 'https://jaredsburrows.com/auth.md';

/** `authorization_endpoint` in the metadata. validate-site.ts compares them. */
export const AUTHORIZATION_PATH = '/oauth/authorize';

/** `token_endpoint` in the metadata. */
export const TOKEN_PATH = '/oauth/token';

/** RFC 6749 requires both headers on every token response. */
const UNCACHEABLE = { 'cache-control': 'no-store', pragma: 'no-cache' };

/**
 * Answers `/oauth/authorize`. No client is registered, and RFC 6749 section
 * 4.1.2.1 forbids a redirect to a URI that cannot be verified. So this never
 * sends a `Location` and never reads the query, or it could be used as an open
 * redirect.
 */
function authorize(request: Request): Response {
  if (!['GET', 'HEAD', 'POST'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD, POST', ...UNCACHEABLE } });
  }
  const body = [
    'unauthorized_client',
    '',
    'This authorization server has no registered clients and supports no',
    'response types, so it cannot authorize this or any request.',
    '',
    'Nothing on jaredsburrows.com needs a token. Every URL is public: fetch it',
    'directly and send no Authorization header.',
    '',
    AUTH_POLICY,
    '',
  ].join('\n');
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 400,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...UNCACHEABLE },
  });
}

/**
 * Answers `/oauth/token`. No grant type is supported, so the answer never
 * depends on the body and the body is not read. The CORS header lets an agent
 * in a browser read the error.
 */
function token(request: Request): Response {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { allow: 'POST', ...UNCACHEABLE } });
  }
  return new Response(JSON.stringify({
    error: 'unsupported_grant_type',
    error_description: 'This authorization server supports no grant types and issues no tokens. Nothing on jaredsburrows.com needs one.',
    error_uri: AUTH_POLICY,
  }), {
    status: 400,
    headers: {
      'content-type': 'application/json;charset=UTF-8',
      'access-control-allow-origin': '*',
      ...UNCACHEABLE,
    },
  });
}

/**
 * Answers a request for one of the two endpoints, or returns null. Only exact
 * paths match, because `/oauth/jwks.json` is a static file.
 */
export function handleOAuth(request: Request): Response | null {
  const { pathname } = new URL(request.url);
  if (pathname === AUTHORIZATION_PATH) return authorize(request);
  if (pathname === TOKEN_PATH) return token(request);
  return null;
}
