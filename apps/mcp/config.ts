import { z } from 'zod'

const serviceUrl = z.url({ protocol: /^https?$/ })
const serviceOrigin = serviceUrl.refine(
  (value) => {
    const url = new URL(value)
    return url.pathname === '/' && !url.search && !url.hash
  },
  {
    message: 'MCP_PUBLIC_URL must be an origin without a path, query, or hash',
  },
)

const emptyStringAsUndefined = (val: unknown) =>
  typeof val === 'string' && val.trim() === '' ? undefined : val

const mcpEnvSchema = z.object({
  NODE_ENV: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3002),
  MCP_PUBLIC_URL: serviceOrigin,
  MCP_API_URL: serviceUrl,
  MCP_API_INTERNAL_URL: z.preprocess(
    emptyStringAsUndefined,
    serviceUrl.optional(),
  ),
  MCP_WEB_URL: serviceUrl,
  MCP_BROWSER_ORIGINS: z
    .string()
    .default('')
    .transform((list) =>
      list
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .pipe(z.array(serviceOrigin)),
  // Fresh token per OpenAI plugin submission (Platform dashboard →
  // MCPs → domain verification). Falls back to the previous token so
  // existing deployments keep verifying until the new value is set.
  // Empty strings count as unset: compose interpolation (`${VAR:-}`) and
  // env files produce those when the operator leaves the value empty.
  OPENAI_APPS_CHALLENGE: z.preprocess(
    emptyStringAsUndefined,
    z.string().trim().min(1).optional(),
  ),
})

export function parseMcpEnv(source: Record<string, string | undefined>) {
  const parsed = mcpEnvSchema.parse(source)

  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    apiUrl: stripTrailingSlash(parsed.MCP_API_URL),
    apiInternalUrl: stripTrailingSlash(
      parsed.MCP_API_INTERNAL_URL ?? parsed.MCP_API_URL,
    ),
    mcpUrl: stripTrailingSlash(parsed.MCP_PUBLIC_URL),
    webUrl: stripTrailingSlash(parsed.MCP_WEB_URL),
    browserHosts: parsed.MCP_BROWSER_ORIGINS.map(
      (origin) => new URL(origin).hostname,
    ),
    openaiAppsChallenge: parsed.OPENAI_APPS_CHALLENGE,
  }
}

function stripTrailingSlash(url: string) {
  return url.replace(/\/+$/, '')
}
