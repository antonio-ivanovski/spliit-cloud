import { describe, expect, it } from 'vitest'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import { accountRouter } from '../account'
import { groupsRouter } from './index'

const ACCOUNT_ID = 'acct-admin'

function auth() {
  return {
    auth: {
      session: { id: 'sess-1' },
      user: {
        id: ACCOUNT_ID,
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice',
      },
    },
  } as never
}

function groupsCaller() {
  return groupsRouter.createCaller(auth())
}

function seedPendingGroup() {
  prismaMock.group.findUnique.mockResolvedValue({
    id: 'grp-1',
    name: 'Trip',
    groupType: 'GROUP',
    archived: false,
    scheduledDeletionAt: new Date('2026-08-01T00:00:00.000Z'),
    ledgerId: 'ledger-1',
    publicViewKey: null,
    ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
  } as never)
  prismaMock.groupMember.findUnique.mockResolvedValue({
    id: 'gm-1',
    groupId: 'grp-1',
    accountId: ACCOUNT_ID,
    role: 'ADMIN',
    status: 'ACTIVE',
    ledgerParticipant: { id: 'lp-1' },
  } as never)
}

describe('pending-deletion group write freeze', () => {
  it('rejects representative group writes with FORBIDDEN', async () => {
    seedPendingGroup()
    const caller = groupsCaller()
    const attempts = [
      () =>
        caller.update({
          groupId: 'grp-1',
          groupFormValues: {
            name: 'Renamed',
            information: '',
            currency: '$',
            currencyCode: 'USD',
            participants: [{ name: 'Owner' }],
          },
        }),
      () =>
        caller.expenses.create({
          groupId: 'grp-1',
          requestId: crypto.randomUUID(),
          expense: {
            expenseDate: new Date(),
            expenseTimeZone: 'UTC',
            title: 'Coffee',
            category: 'general',
            amount: 100,
            paidBySplitMode: 'BY_AMOUNT',
            paidByList: [{ participant: 'lp-1', shares: 100 }],
            isMultiPayer: false,
            splitMode: 'EVENLY',
            paidFor: [{ participant: 'lp-1', shares: 1 }],
            documents: [],
            recurrenceRule: 'NONE',
            recurrence: null,
          },
        }),
      () => caller.members.remove({ groupId: 'grp-1', memberId: 'gm-other' }),
      () =>
        caller.subgroups.create({
          groupId: 'grp-1',
          requestId: crypto.randomUUID(),
          name: 'Ski',
          participantIds: ['lp-1', 'lp-2'],
        }),
    ]

    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringMatching(/pending deletion/i),
      })
    }
    expect(prismaMock.group.update).not.toHaveBeenCalled()
    expect(prismaMock.expense.create).not.toHaveBeenCalled()
    expect(prismaMock.groupMember.update).not.toHaveBeenCalled()
    expect(prismaMock.subgroup.create).not.toHaveBeenCalled()
  })

  it('keeps view-link reads and split-preset list reads available', async () => {
    seedPendingGroup()
    prismaMock.splitPreset.findMany.mockResolvedValue([] as never)
    prismaMock.accountGroupPreference.findUnique.mockResolvedValue(
      null as never,
    )

    const view = await groupsCaller().view.get({ groupId: 'grp-1' })
    expect(view).toEqual({ url: null, canManage: false })

    const presets = await groupsCaller().splitPresets.list({
      groupId: 'grp-1',
    })
    expect(presets.canManageShared).toBe(false)
    expect(presets.canManagePersonal).toBe(false)
  })

  it('keeps per-account group preference writes available', async () => {
    seedPendingGroup()
    prismaMock.accountGroupPreference.upsert.mockResolvedValue({
      starred: true,
      hidden: false,
    } as never)

    const result = await accountRouter
      .createCaller(auth())
      .setPreference({ groupId: 'grp-1', starred: true })

    expect(result).toEqual({ preferences: { starred: true, hidden: false } })
  })
})
