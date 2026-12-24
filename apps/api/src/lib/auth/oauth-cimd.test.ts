// organize-imports-ignore: ../../test/mocks must be imported before any module
// that loads better-auth or @spliit/db so vi.mock is registered before those
// modules are evaluated.
import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider'
import { describe, expect, it, vi } from 'vitest'

import '../../test/mocks'
import type { AuthInstance } from './index'
import { getApiBaseUrl } from './urls'

// `vi.importActual` returns the real (un-mocked) module so we can inspect the
// metadata produced by the auth options configured in `lib/auth/index.ts`.
const realAuthModule = (await vi.importActual('./index')) as {
  auth: AuthInstance
}

describe('OAuth Client ID Metadata Document (CIMD) config', () => {
  it('advertises CIMD while keeping DCR available as the fallback', async () => {
    const response = await oauthProviderAuthServerMetadata(realAuthModule.auth)(
      new Request(`${getApiBaseUrl()}/.well-known/oauth-authorization-server`),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      client_id_metadata_document_supported: true,
      registration_endpoint: `${getApiBaseUrl()}/auth/oauth2/register`,
    })
  })
})
