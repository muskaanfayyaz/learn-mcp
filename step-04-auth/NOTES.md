https://learn-mcp-step-04.muskaan-fayyaz.workers.dev/mcp

# Step 4 notes — Better Auth and D1

## What this step does

The Stockroom notes server is protected by OAuth through Better Auth. Each
request uses the verified user's ID and company from the access token, then
checks the user's current membership and role in D1. Notes stay in Workers KV
and are scoped to both company and user.

## Architecture decisions

- **Better Auth for OAuth.** The `@better-auth/mcp` plugin provides the OAuth
  provider and protected-resource metadata; the MCP handler protects `/mcp`.
- **D1 for authentication, KV for notes.** Better Auth's user, session,
  organization, membership, client, and key data live in D1. Note records live
  in the separate `NOTES` KV namespace.
- **CIMD with DCR fallback.** Client ID Metadata Documents are configured as
  the preferred registration method. Dynamic Client Registration remains
  available for older clients.
- **Identity comes from verified claims and live membership.** The server
  reads `sub` and `org_id` from the verified token, then looks up the current
  role in D1 on each request. Tools do not accept a user or company ID.
- **Notes are private per user within a company.** KV keys use
  `org:<orgId>:user:<userId>:note:<noteId>`. Note tools, resources, and
  pagination list only that user's prefix.
- **Company member listing is admin-only.** `list_company_members` checks the
  caller's live role and returns a 403-style error to non-admin members.
- **No SSO yet.** The step's optional SSO extension remains future work.

## Security and implementation notes

- The MCP access-token handler checks the token and resource audience. The
  current source also requires the `mcp:tools` scope and returns an
  `insufficient_scope` response when it is missing.
- The CIMD fetcher uses manual redirect handling, rejects HTTP statuses 301,
  302, 303, 307, and 308, and allows 304 for `If-None-Match` revalidation.
- OAuth callback URIs are validated by Better Auth's OAuth provider during
  authorization and checked again during code exchange.
- `/mcp` has CORS handling for cross-origin MCP clients. Authenticated calls
  use explicit bearer tokens.
- The `BETTER_AUTH_SECRET` is stored as a Cloudflare secret, not in this file.
  The temporary deployment secrets file was removed after deployment.

## Connection troubleshooting

The deployed metadata endpoint returned HTTP 200, the authorize endpoint
returned HTTP 302, and an unauthenticated `/mcp` request returned HTTP 401 when
checked from PowerShell over HTTP/1.1. Browser sign-in attempts in Claude and
ChatGPT showed QUIC or connection-reset errors, so successful client sign-in
has not yet been confirmed. Retest from another browser or network.

## Testing status

- `npm.cmd test`: 23 tests passed, including per-user note isolation,
  admin-only member listing, missing-scope rejection, each rejected CIMD
  redirect status, and 304 revalidation.
- `npm.cmd run typecheck`: passed.
- The current source's `mcp:tools` enforcement fix has not yet been deployed.
