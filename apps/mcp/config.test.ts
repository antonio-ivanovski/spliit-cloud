import { describe, expect, it } from 'vitest'

import { parseMcpEnv } from './config'

describe('parseMcpEnv', () => {
  it('requires every service URL', () => {
    expect(() => parseMcpEnv({})).toThrow()
  })

  it('normalizes configured URLs and defaults the port', () => {
    expect(
      parseMcpEnv({
        MCP_API_URL: 'https://api.spliit.example/',
        MCP_PUBLIC_URL: 'https://mcp.spliit.example/',
        MCP_WEB_URL: 'https://spliit.example/',
      }),
    ).toEqual({
      nodeEnv: undefined,
      port: 3002,
      apiUrl: 'https://api.spliit.example',
      apiInternalUrl: 'https://api.spliit.example',
      mcpUrl: 'https://mcp.spliit.example',
      webUrl: 'https://spliit.example',
      browserHosts: [],
      openaiAppsChallenge: undefined,
    })
  })

  it('uses a separate internal API origin without changing the public OAuth origin', () => {
    const config = parseMcpEnv({
      MCP_API_URL: 'https://api.spliit.example',
      MCP_API_INTERNAL_URL: 'http://api:3001/',
      MCP_PUBLIC_URL: 'https://mcp.spliit.example',
      MCP_WEB_URL: 'https://spliit.example',
    })
    expect(config.apiUrl).toBe('https://api.spliit.example')
    expect(config.apiInternalUrl).toBe('http://api:3001')
  })

  it('falls back to the public API origin for an empty internal URL', () => {
    const config = parseMcpEnv({
      MCP_API_URL: 'https://api.spliit.example',
      MCP_API_INTERNAL_URL: '',
      MCP_PUBLIC_URL: 'https://mcp.spliit.example',
      MCP_WEB_URL: 'https://spliit.example',
    })
    expect(config.apiInternalUrl).toBe('https://api.spliit.example')
  })

  it('passes through a configured OpenAI Apps challenge token', () => {
    expect(
      parseMcpEnv({
        MCP_API_URL: 'https://api.spliit.example',
        MCP_PUBLIC_URL: 'https://mcp.spliit.example',
        MCP_WEB_URL: 'https://spliit.example',
        OPENAI_APPS_CHALLENGE: 'fresh-portal-token',
      }).openaiAppsChallenge,
    ).toBe('fresh-portal-token')
  })

  it('treats an empty OpenAI Apps challenge as unset', () => {
    for (const challenge of ['', '   ']) {
      expect(
        parseMcpEnv({
          MCP_API_URL: 'https://api.spliit.example',
          MCP_PUBLIC_URL: 'https://mcp.spliit.example',
          MCP_WEB_URL: 'https://spliit.example',
          OPENAI_APPS_CHALLENGE: challenge,
        }).openaiAppsChallenge,
      ).toBeUndefined()
    }
  })

  it('rejects malformed URLs and ports', () => {
    expect(() =>
      parseMcpEnv({
        MCP_API_URL: 'api',
        MCP_PUBLIC_URL: 'mcp',
        MCP_WEB_URL: 'web',
        PORT: 'zero',
      }),
    ).toThrow()
  })

  it('requires MCP_PUBLIC_URL to be a service origin', () => {
    expect(() =>
      parseMcpEnv({
        MCP_API_URL: 'https://api.spliit.example',
        MCP_PUBLIC_URL: 'https://mcp.spliit.example/mcp',
        MCP_WEB_URL: 'https://spliit.example',
      }),
    ).toThrow('MCP_PUBLIC_URL must be an origin')
  })
})
