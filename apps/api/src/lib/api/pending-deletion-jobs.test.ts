import { describe, expect, it } from 'vitest'

import '../../test/mocks'
import { prismaMock } from '../../test/state'
import { processCategorizationJob } from './bulk-categorization-run'
import { autoAcceptPendingFriendInvitationsForAccount } from './friends'

describe('pending-deletion background jobs', () => {
  it('skips friend invitation auto-accept when deletion was scheduled', async () => {
    prismaMock.groupInvitation.findMany.mockResolvedValue([
      {
        id: 'inv-1',
        groupId: 'grp-1',
        invitedById: 'acct-inviter',
        role: 'ADMIN',
        email: 'friend@example.com',
        temporaryName: null,
        ledgerParticipantId: 'lp-1',
      },
    ] as never)
    prismaMock.group.findUnique.mockResolvedValue({
      ledgerId: 'ledger-1',
      scheduledDeletionAt: new Date('2026-08-01T00:00:00.000Z'),
    } as never)

    await autoAcceptPendingFriendInvitationsForAccount({
      accountId: 'acct-friend',
      accountEmail: 'friend@example.com',
    })

    expect(prismaMock.groupInvitation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.groupMember.upsert).not.toHaveBeenCalled()
  })

  it('does not claim or write a categorization run for a pending-deletion group', async () => {
    prismaMock.bulkCategorizationRun.findUnique.mockResolvedValue({
      groupId: 'grp-1',
    } as never)
    prismaMock.group.findUnique.mockResolvedValue({
      scheduledDeletionAt: new Date('2026-08-01T00:00:00.000Z'),
    } as never)

    await processCategorizationJob('run-1', 'full', 'attempt-1')

    expect(prismaMock.bulkCategorizationRun.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.expense.updateMany).not.toHaveBeenCalled()
  })
})
