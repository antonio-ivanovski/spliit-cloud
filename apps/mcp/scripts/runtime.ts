import { fileURLToPath } from 'node:url'

// This entry is bundled to apps/mcp/.mcp-use/build/runtime.mjs. Match
// `mcp-use start` so view and public assets resolve from the project root
// regardless of the caller's working directory.
process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
process.env.NODE_ENV ??= 'production'

const { default: server } = await import('../.mcp-use/build/index.js')

const listener = await server.listen()
console.log(`Spliit Cloud Assistant MCP server is running at ${listener.url}`)

const shutdown = () => {
  void server.close().finally(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
