# NOTES

**Live MCP server:** https://learn-mcp-step-01.muskaan-fayyaz.workers.dev/mcp

Learner write-up for step 1. (Bootcamp-owned `README.md` is left alone, per `AGENTS.md`.)

## Run it locally

```powershell
cd step-01-hello-world
npm install
npm run dev
```

This starts `cf dev` (delegating to Vite+ with `@cloudflare/vite-plugin`), serving the MCP endpoint at `http://localhost:5173/mcp`. Point the [MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector) at it:

```powershell
npx @modelcontextprotocol/inspector --server-url http://localhost:5173/mcp --transport http
```

That opens a browser UI where you can list and call `greet` and `get_time` interactively. (CLI check with the same package: `npx @modelcontextprotocol/inspector --cli http://localhost:5173/mcp --transport http --method tools/list`.)

## Test

```powershell
npm run typecheck   # runs cf workers types && tsc (--noEmit)
npm test            # runs vp test (Vitest + @cloudflare/vitest-plugin)
```

`npm test` executes the suite inside the real Cloudflare Workers runtime via `@cloudflare/vitest-plugin`. In `test/index.test.ts`, the concurrency test sends 20 concurrent `POST /mcp` `tools/call` requests to `greet` with distinct names (`User-01` through `User-20`) and verifies that each response preserves its own `id`, `name`, and greeting — proof that building a fresh `McpServer` per request inside `createServer()` (the factory passed to module-level `createMcpHandler`) keeps concurrent callers isolated.

If `McpServer` were created once at module scope instead of inside the factory, a single instance would be shared across every concurrent request hitting that Worker isolate: `Server.connect()` would reject overlapping transports with `AlreadyConnected`, and any per-request or per-user state on the server could leak across unrelated callers. This test catches that regression if anyone later moves `new McpServer(...)` out of the factory.

## Deploy

```powershell
npx cf auth login   # once, opens a browser to authorize Cloudflare CLI
npm run deploy      # runs cf deploy
```

Logging in requires a browser to approve OAuth, so it runs on your local machine. On a brand-new Cloudflare account, `cf deploy` also registers your `workers.dev` subdomain (`muskaan-fayyaz.workers.dev`). The MCP endpoint for clients is that Worker URL plus `/mcp`:

```text
https://learn-mcp-step-01.muskaan-fayyaz.workers.dev/mcp
```

Add that URL as a custom connector (no auth) in claude.ai / Claude Desktop and in ChatGPT Plugins (custom MCP server) to test it against real clients.

## Gotchas worth remembering

- **`GET /mcp` returns `405 Method not allowed.`:** Opening the `/mcp` URL in a browser tab (or running `curl -I`) sends `GET`, and the MCP Inspector also probes `GET /mcp` in Legacy mode. Because `createMcpHandler` is stateless (no sessions or standalone SSE streams), `GET` and `DELETE` intentionally return HTTP `405` with `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}` while `POST /mcp` runs `tools/list` and `tools/call` normally.
- **New `workers.dev` SSL propagation:** Right after registering a new `workers.dev` subdomain, HTTPS requests may fail TLS handshakes (`ERR_CONNECTION_CLOSED`) for a couple of minutes until Cloudflare finishes issuing the edge certificate.

## Cross-client testing

- **Claude** (custom connector under **Customize → Connectors**, tested 2026-12-14): `greet` ran against the live Worker and returned `"Hello, Muskaan Fayyaz! Welcome to Stockroom's MCP server."` and
  `get_time` returned the live date/time for `Asia/Karachi` (confirms the optional `timezone`
  argument works, not just the no-argument default).and the current Pakistan time.

- **ChatGPT** (custom MCP server in **ChatGPT Plugins**, no authentication): the same two tools, same result `"Hello, Muskaan Fayyaz! Welcome to Stockroom's MCP server."` and the current Pakistan time.

Save screenshots of both runs in `step-01-hello-world/` as `claude.png` and `chatgpt.png` (cropped of anything private) for the submission checklist.

## Reflection

- **What I learned:** I learned how to connect an MCP server with ChatGPT and execute simple tools.
- **What was hard, and how I got past it:** Understanding how ChatGPT calls external tools was confusing at first, but testing the greeting and time tools made it clearer.
- **What I will learn next on my own:** How AI selects the right MCP tool.
