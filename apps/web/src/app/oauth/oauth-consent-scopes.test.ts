import { describe, expect, it } from 'vitest'

import { describeScopes, KNOWN_SCOPES } from './oauth-consent-scopes'

const sharedRead = 'spliit:shared-expenses:read'
const sharedManage = 'spliit:shared-expenses:manage'
const sharedDelete = 'spliit:shared-expenses:delete'

describe('shared-expense OAuth consent scopes', () => {
  it('recognizes every shared-expense scope as a named permission', () => {
    expect(KNOWN_SCOPES.has(sharedRead)).toBe(true)
    expect(KNOWN_SCOPES.has(sharedManage)).toBe(true)
    expect(KNOWN_SCOPES.has(sharedDelete)).toBe(true)
  })

  it('shows implied shared-expense read access for manage and delete', () => {
    expect(describeScopes([sharedManage]).map((grant) => grant.scope)).toEqual([
      sharedRead,
      sharedManage,
    ])
    expect(describeScopes([sharedDelete]).map((grant) => grant.scope)).toEqual([
      sharedRead,
      sharedDelete,
    ])
    expect(describeScopes([sharedRead]).map((grant) => grant.scope)).toEqual([
      sharedRead,
    ])
  })

  it('keeps shared-expense implications within the shared-expense resource', () => {
    const scopes = describeScopes([sharedManage, sharedDelete]).map(
      (grant) => grant.scope,
    )

    expect(scopes).toEqual([sharedRead, sharedManage, sharedDelete])
    expect(scopes).not.toContain('spliit:expenses:read')
    expect(scopes).not.toContain('spliit:groups:read')
  })
})
