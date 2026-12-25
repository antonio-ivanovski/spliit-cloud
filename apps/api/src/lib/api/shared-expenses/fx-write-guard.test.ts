import { TRPCError } from '@trpc/server'
import { describe, expect, it } from 'vitest'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import type { TxClient } from './access'
import { assertSharedExpenseFxWriteConsistent } from './fx-write-guard'

const date = new Date('2026-01-15T12:00:00.000Z')
const usd = { currency: '$', currencyCode: 'USD' }
const eur = { currency: '€', currencyCode: 'EUR' }
const gbp = { currency: '£', currencyCode: 'GBP' }
const jpy = { currency: '¥', currencyCode: 'JPY' }

function snapshot(
  from: { currency: string; currencyCode: string | null },
  to: { currency: string; currencyCode: string | null },
  rate: number,
  lookupDate = '2026-01-15',
  expenseDate?: string,
) {
  return {
    from,
    to,
    rate,
    source: 'CUSTOM',
    lookupDate,
    asOfDate: lookupDate,
    ...(expenseDate ? { expenseDate } : {}),
  }
}

function storedSnapshots(...snapshots: ReturnType<typeof snapshot>[]) {
  return { version: 1, snapshots }
}

function expenseRow(
  overrides: {
    amount?: number
    originalAmount?: number
    originalCurrency?: string
    conversionRate?: number
    expenseDate?: Date
    paidBy?: Array<{ ledgerParticipantId: string; shares: number }>
    paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
  } = {},
) {
  const originalAmount = overrides.originalAmount ?? 900
  const amount = overrides.amount ?? 990
  return {
    id: 'exp-1',
    ledgerId: 'ledger-shared',
    amount,
    createdAt: date,
    expenseDate: overrides.expenseDate ?? date,
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: 'EVENLY' as const,
    paidBySplitMode: 'BY_AMOUNT' as const,
    originalAmount,
    originalCurrency: overrides.originalCurrency ?? 'USD',
    conversionRate: overrides.conversionRate ?? 1.1,
    conversionSource: 'CUSTOM' as const,
    paidByList: overrides.paidBy ?? [
      { ledgerParticipantId: 'sp-a', shares: originalAmount },
    ],
    paidFor: overrides.paidFor ?? [
      { ledgerParticipantId: 'sp-a', shares: 1 },
      { ledgerParticipantId: 'sp-b', shares: 1 },
      { ledgerParticipantId: 'sp-p', shares: 1 },
    ],
    items: [],
    itemizedRemainder: null,
  }
}

function sharedRow(
  overrides: {
    ledger?: { currency: string; currencyCode: string | null }
    fxSnapshots?: unknown
    participants?: Array<{
      ledgerParticipantId: string
      accountId: string | null
      removedAt: Date | null
      pendingFriendGroupId?: string | null
    }>
    expense?: ReturnType<typeof expenseRow>
  } = {},
) {
  return {
    id: 'shared-1',
    ledger: overrides.ledger ?? eur,
    fxSnapshots:
      overrides.fxSnapshots ??
      storedSnapshots(
        snapshot(usd, eur, 0.9),
        snapshot(usd, gbp, 0.8),
        snapshot(usd, jpy, 150),
      ),
    participants: overrides.participants ?? [
      {
        ledgerParticipantId: 'sp-a',
        accountId: 'acct-a',
        removedAt: null,
        pendingFriendGroupId: null,
      },
      {
        ledgerParticipantId: 'sp-b',
        accountId: 'acct-b',
        removedAt: null,
        pendingFriendGroupId: null,
      },
      {
        ledgerParticipantId: 'sp-p',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-pending',
      },
    ],
    expense: overrides.expense ?? expenseRow(),
  }
}

function pendingGroupRow() {
  return {
    id: 'grp-pending',
    groupType: 'FRIEND' as const,
    friendPairKey: null,
    ledger: jpy,
    members: [{ accountId: 'acct-a', ledgerParticipant: { id: 'lp-a' } }],
    invitations: [{ id: 'inv-1', ledgerParticipantId: 'lp-p' }],
  }
}

function stubTx(
  args: {
    shared?: ReturnType<typeof sharedRow> | null
    pairGroups?: Array<{
      friendPairKey: string
      ledger: { currency: string; currencyCode: string | null }
    }>
    pendingGroup?: ReturnType<typeof pendingGroupRow> | null
  } = {},
) {
  prismaMock.sharedExpense.findUnique.mockResolvedValue(
    (args.shared === undefined ? sharedRow() : args.shared) as never,
  )
  prismaMock.group.findMany.mockResolvedValue(
    (args.pairGroups ?? [
      { friendPairKey: 'acct-a:acct-b', ledger: gbp },
    ]) as never,
  )
  prismaMock.group.findUnique.mockResolvedValue(
    (args.pendingGroup === undefined
      ? pendingGroupRow()
      : args.pendingGroup) as never,
  )
  return { tx: prismaMock as unknown as TxClient }
}

async function expectRetryableConflict(promise: Promise<unknown>) {
  const error = await promise.catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(TRPCError)
  expect(error).toMatchObject({
    code: 'CONFLICT',
    message: expect.stringMatching(/retry/i),
  })
}

describe('assertSharedExpenseFxWriteConsistent', () => {
  it('accepts snapshots covering shared ledger, active pair, and pending pair destinations', async () => {
    const { tx } = stubTx()
    await expect(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    ).resolves.toBeUndefined()
  })

  it('rejects a stale plan missing a snapshot for the pair ledger currency changed by a swap', async () => {
    const { tx } = stubTx({
      shared: sharedRow({
        fxSnapshots: storedSnapshots(
          snapshot(usd, eur, 0.9),
          snapshot(usd, gbp, 0.8),
        ),
      }),
      pairGroups: [{ friendPairKey: 'acct-a:acct-b', ledger: jpy }],
    })
    await expectRetryableConflict(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    )
  })

  it('rejects a snapshot whose lookup date does not match a past persisted expense date', async () => {
    const staleDate = snapshot(usd, eur, 0.9, '2026-01-09')
    const { tx } = stubTx({
      shared: sharedRow({
        expense: expenseRow({ expenseDate: new Date('2026-01-10T12:00:00Z') }),
        fxSnapshots: storedSnapshots(
          staleDate,
          snapshot(usd, gbp, 0.8),
          snapshot(usd, jpy, 150),
        ),
      }),
    })
    await expectRetryableConflict(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    )
  })

  it('accepts a future-dated snapshot frozen on an earlier UTC day', async () => {
    const earlier = '2026-01-14'
    const { tx } = stubTx({
      shared: sharedRow({
        expense: expenseRow({
          expenseDate: new Date('2026-02-01T12:00:00Z'),
        }),
        fxSnapshots: storedSnapshots(
          snapshot(usd, eur, 0.9, earlier),
          snapshot(usd, gbp, 0.8, earlier),
          snapshot(usd, jpy, 150, earlier),
        ),
      }),
    })
    await expect(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    ).resolves.toBeUndefined()
  })

  it('rejects a preserved snapshot whose requested expense date changed', async () => {
    const { tx } = stubTx({
      shared: sharedRow({
        expense: expenseRow({
          expenseDate: new Date('2026-02-02T12:00:00Z'),
        }),
        fxSnapshots: storedSnapshots(
          snapshot(usd, eur, 0.9, '2026-01-15', '2026-02-01'),
          snapshot(usd, gbp, 0.8, '2026-01-15', '2026-02-02'),
          snapshot(usd, jpy, 150, '2026-01-15', '2026-02-02'),
        ),
      }),
    })
    await expectRetryableConflict(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    )
  })

  it.each([
    ['overflow', 1e15],
    ['zero rounding', 0.0001],
  ])(
    'rejects %s conversions instead of letting reads silently skip the debt',
    async (_name, pairRate) => {
      const { tx } = stubTx({
        shared: sharedRow({
          fxSnapshots: storedSnapshots(
            snapshot(usd, eur, 0.9),
            snapshot(usd, gbp, pairRate),
            snapshot(usd, jpy, 150),
          ),
        }),
      })
      await expectRetryableConflict(
        assertSharedExpenseFxWriteConsistent({
          tx,
          sharedExpenseId: 'shared-1',
          todayIso: '2026-01-15',
        }),
      )
    },
  )

  it('rejects a missing snapshot for a live inviter-to-pending destination', async () => {
    const { tx } = stubTx({
      shared: sharedRow({
        fxSnapshots: storedSnapshots(
          snapshot(usd, eur, 0.9),
          snapshot(usd, gbp, 0.8),
        ),
      }),
    })
    await expectRetryableConflict(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    )
  })

  it('rejects a required pair whose friend ledger is missing after reconciliation', async () => {
    const { tx } = stubTx({ pairGroups: [] })
    await expectRetryableConflict(
      assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: 'shared-1',
        todayIso: '2026-01-15',
      }),
    )
  })
})
