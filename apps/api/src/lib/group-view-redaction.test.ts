import { describe, expect, it } from 'vitest'

import {
  redactExpenseListShares,
  redactGroupForViewer,
} from './group-view-redaction'

describe('public group redaction', () => {
  it('removes invitations and contact fields while preserving useful names', () => {
    const group = {
      id: 'group-1',
      friendPairKey: 'pair-secret',
      deletionRequestedById: 'account-1',
      invitations: [{ id: 'invite-1', email: 'pending@example.com' }],
      members: [
        {
          id: 'member-1',
          accountId: 'account-1',
          account: {
            id: 'account-1',
            name: 'Alice',
            email: 'alice@example.com',
            image: 'https://example.com/avatar.png',
          },
          ledgerParticipant: { id: 'participant-1', groupMemberId: 'member-1' },
        },
      ],
      participants: [
        {
          id: 'participant-1',
          name: 'Alice',
          pending: false,
          account: {
            id: 'account-1',
            name: 'Alice',
            email: 'alice@example.com',
            image: 'https://example.com/avatar.png',
          },
        },
        {
          id: 'participant-2',
          name: 'pending@example.com',
          pending: true,
          account: null,
        },
      ],
    }

    const redacted = redactGroupForViewer(group as never)

    expect(redacted.friendPairKey).toBeNull()
    expect(redacted.deletionRequestedById).toBeNull()
    expect(redacted.invitations).toEqual([])
    expect(redacted.members[0]?.account).toEqual({
      id: expect.stringMatching(/^public_/),
      name: 'Alice',
      image: 'https://example.com/avatar.png',
    })
    expect(redacted.members[0]?.account).not.toHaveProperty('email')
    expect(redacted.participants[0]?.account).toEqual({
      id: expect.stringMatching(/^public_/),
      name: 'Alice',
      image: 'https://example.com/avatar.png',
    })
    expect(redacted.participants[1]?.name).toBe('')
  })

  it('masks email-shaped share names and raw account ids on expense list rows', () => {
    const expense = {
      id: 'exp-1',
      paidByList: [
        {
          shares: 1000,
          ledgerParticipant: {
            id: 'lp-1',
            name: 'Ada',
            account: { id: 'acct-1', name: 'Ada', image: null },
          },
        },
      ],
      paidFor: [
        {
          shares: 500,
          ledgerParticipant: {
            id: 'lp-2',
            name: 'pending@example.com',
            account: null,
          },
        },
      ],
    }

    const redacted = redactExpenseListShares(expense)

    expect(redacted.paidByList[0]?.ledgerParticipant.account?.id).toBe(
      'public_lp-1',
    )
    expect(redacted.paidByList[0]?.ledgerParticipant.name).toBe('Ada')
    expect(redacted.paidFor[0]?.ledgerParticipant.name).toBe('')
  })
})
