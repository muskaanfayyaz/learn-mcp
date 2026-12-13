Live MCP URL: https://learn-mcp-step-01.muskaan-fayyaz.workers.dev/mcp

## Run locally

```powershell
cd step-01-hello-world
npm install
npm run dev
```

The local server listens on `http://localhost:5173/`, with the MCP endpoint at `http://localhost:5173/mcp`.

Open the MCP Inspector against the local server:

```powershell
npx @modelcontextprotocol/inspector --server-url http://localhost:5173/mcp --transport http
```

## Test

```powershell
npm run typecheck   # generates .cloudflare/types/index.d.ts and runs tsc --noEmit
npm test            # runs Vitest in the Cloudflare Workers runtime (@cloudflare/vitest-plugin)
npm run build       # builds the Worker bundle via Cloudflare's Vite plugin
```

## Deploy

Sign in to your Cloudflare account once, then deploy:

```powershell
npx cf auth login
npm run deploy      # runs cf deploy
```

Connect Claude (**Customize → Connectors → + Add → Add custom connector**) and ChatGPT (**ChatGPT Plugins → + → Add custom MCP server**, **No authentication**) to:

`https://learn-mcp-step-01.muskaan-fayyaz.workers.dev/mcp`

## Practice questions

Practice: <!-- Answer the 10 practice questions on your own first, then record: 1 X, 2 X, ... -->

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
