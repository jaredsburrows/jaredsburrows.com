# auth.md

Authentication policy for `jaredsburrows.com`.

Nothing here needs authentication. Every URL is public. There are no accounts,
no API keys and no tokens.

- **Registration:** none. There is no registration endpoint, and dynamic client
  registration is not supported.
- **API key:** none. `/api/talks.json`, `/api/openapi.json` and
  `/api/health.json` are public.
- **`Authorization` header:** don't send one. It is ignored if you do.

## OAuth metadata

The OAuth metadata says the same thing, for clients that look for it. Don't start
an authorization flow.

- [`/.well-known/oauth-protected-resource`](/.well-known/oauth-protected-resource)
  (RFC 9728) lists no scopes and no bearer methods.
- [`/.well-known/oauth-authorization-server`](/.well-known/oauth-authorization-server)
  (RFC 8414) lists no grant types and no response types. Its key set is empty.
- `/oauth/authorize` refuses every request and never redirects.
- `/oauth/token` answers every request with `unsupported_grant_type`.

## Contact

Report security issues to the address in
[`/.well-known/security.txt`](/.well-known/security.txt). Crawling and training
permissions are in [`/robots.txt`](/robots.txt).

## The MCP server

`POST /mcp` is public too. Connect without an `Authorization` header. Its two
tools, `list_talks` and `get_talk`, are read-only and return the same data as
[`/api/talks.json`](/api/talks.json).
[`/mcp/server-card`](/mcp/server-card) describes the server.
