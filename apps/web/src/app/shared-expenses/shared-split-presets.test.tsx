import { beforeEach, describe, expect, it } from 'vitest'

import { presetToFormSplit } from '@/app/groups/[groupId]/expenses/expense-form/split-presets'

import type { SharedExpenseDetails } from './shared-expense-group'
import { buildSharedExpenseGroup } from './shared-expense-group'
import {
  readSharedSplitPresets,
  resolveSharedSplitPreset,
  saveSharedSplitPreset,
  serializeSharedPresetRows,
  sharedSplitPresetStorageKey,
} from './shared-split-presets'

function sharedExpense(
  participants: SharedExpenseDetails['participants'],
): SharedExpenseDetails {
  return {
    id: 'shared-1',
    ledgerId: 'ledger-1',
    expenseId: null,
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'acct-me',
    isDraft: true,
    canEdit: true,
    canDelete: true,
    fxSnapshots: [],
    participants,
    expense: null,
    activities: [],
  }
}

function participant(
  id: string,
  name: string,
  accountId: string | null,
  pendingFriendGroupId: string | null = null,
): SharedExpenseDetails['participants'][number] {
  return {
    id,
    accountId,
    name,
    image: null,
    removed: false,
    pending: accountId == null,
    pendingFriendGroupId,
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

describe('personal shared split presets', () => {
  it('stores stable participant identities and resolves them onto fresh ledger ids', () => {
    const firstGroup = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-old-alex', 'Alex', 'acct-alex'),
        participant('lp-old-sam', 'Sam', 'acct-sam'),
      ]),
    )
    const saved = saveSharedSplitPreset({
      accountId: 'acct-alex',
      group: firstGroup,
      name: 'Alex 60 / Sam 40',
      target: 'PAID_FOR',
      splitMode: 'BY_PERCENTAGE',
      rows: [
        { participant: 'lp-old-alex', shares: 60 },
        { participant: 'lp-old-sam', shares: 40 },
      ],
    })

    expect(saved.record).toMatchObject({
      ownerAccountId: 'acct-alex',
      name: 'Alex 60 / Sam 40',
      target: 'PAID_FOR',
      splitMode: 'BY_PERCENTAGE',
      participants: [
        { identity: 'account:acct-alex', name: 'Alex', shares: 6000 },
        { identity: 'account:acct-sam', name: 'Sam', shares: 4000 },
      ],
    })
    expect(saved.records).toHaveLength(1)

    const secondGroup = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-new-alex', 'Alex', 'acct-alex'),
        participant('lp-new-sam', 'Sam', 'acct-sam'),
      ]),
    )
    const resolved = resolveSharedSplitPreset(saved.record!, secondGroup)

    expect(resolved).toMatchObject({
      id: saved.record!.id,
      scope: 'PERSONAL',
      ownerAccountId: 'acct-alex',
      splitMode: 'BY_PERCENTAGE',
      participants: [
        { participant: 'lp-new-alex', shares: 6000 },
        { participant: 'lp-new-sam', shares: 4000 },
      ],
    })
    expect(presetToFormSplit(resolved!)).toEqual({
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'lp-new-alex', shares: 60 },
        { participant: 'lp-new-sam', shares: 40 },
      ],
    })
  })

  it('isolates personal presets per account on the same device', () => {
    const group = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-alex', 'Alex', 'acct-alex'),
        participant('lp-sam', 'Sam', 'acct-sam'),
      ]),
    )
    saveSharedSplitPreset({
      accountId: 'acct-alex',
      group,
      name: 'Alex pays all',
      target: 'PAID_BY',
      splitMode: 'EVENLY',
      rows: [{ participant: 'lp-alex', shares: 1 }],
    })

    expect(readSharedSplitPresets('acct-alex')).toHaveLength(1)
    expect(readSharedSplitPresets('acct-sam')).toEqual([])
    expect(
      window.localStorage.getItem(sharedSplitPresetStorageKey('acct-alex')),
    ).toContain('Alex pays all')
    expect(
      window.localStorage.getItem(sharedSplitPresetStorageKey('acct-sam')),
    ).toBeNull()
  })

  it('keys pending friends by pendingFriendGroupId, never by same display name', () => {
    const group = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-alex', 'Alex', 'acct-alex'),
        participant('lp-pending-1', 'Sam', null, 'fg-pending-1'),
        participant('lp-pending-2', 'Sam', null, 'fg-pending-2'),
      ]),
    )
    const saved = saveSharedSplitPreset({
      accountId: 'acct-alex',
      group,
      name: 'Two pending Sams',
      target: 'PAID_FOR',
      splitMode: 'BY_PERCENTAGE',
      rows: [
        { participant: 'lp-alex', shares: 50 },
        { participant: 'lp-pending-1', shares: 25 },
        { participant: 'lp-pending-2', shares: 25 },
      ],
    })

    expect(saved.record?.participants).toEqual([
      { identity: 'account:acct-alex', name: 'Alex', shares: 5000 },
      { identity: 'pending:fg-pending-1', name: 'Sam', shares: 2500 },
      { identity: 'pending:fg-pending-2', name: 'Sam', shares: 2500 },
    ])

    const nextGroup = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-alex-new', 'Alex', 'acct-alex'),
        participant('lp-pending-2-new', 'Sam', null, 'fg-pending-2'),
        participant('lp-pending-1-new', 'Sam', null, 'fg-pending-1'),
      ]),
    )
    const resolved = resolveSharedSplitPreset(saved.record!, nextGroup)

    expect(resolved?.participants).toEqual([
      { participant: 'lp-alex-new', shares: 5000 },
      { participant: 'lp-pending-1-new', shares: 2500 },
      { participant: 'lp-pending-2-new', shares: 2500 },
    ])
  })

  it('fails closed when an identity is missing or legacy name-based', () => {
    const groupWithoutPendingId = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-alex', 'Alex', 'acct-alex'),
        participant('lp-pending-no-id', 'Sam', null, null),
      ]),
    )
    expect(
      serializeSharedPresetRows({
        group: groupWithoutPendingId,
        splitMode: 'EVENLY',
        rows: [
          { participant: 'lp-alex', shares: 1 },
          { participant: 'lp-pending-no-id', shares: 1 },
        ],
      }),
    ).toBeNull()
    expect(
      saveSharedSplitPreset({
        accountId: 'acct-alex',
        group: groupWithoutPendingId,
        name: 'No stable pending id',
        target: 'PAID_FOR',
        splitMode: 'EVENLY',
        rows: [
          { participant: 'lp-alex', shares: 1 },
          { participant: 'lp-pending-no-id', shares: 1 },
        ],
      }).record,
    ).toBeNull()

    const legacyRecord = {
      id: 'legacy',
      ownerAccountId: 'acct-alex',
      name: 'Legacy name key',
      target: 'PAID_FOR',
      splitMode: 'EVENLY',
      participants: [{ identity: 'name:sam', name: 'Sam', shares: 1 }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    window.localStorage.setItem(
      sharedSplitPresetStorageKey('acct-alex'),
      JSON.stringify([legacyRecord]),
    )
    expect(readSharedSplitPresets('acct-alex')).toEqual([])
    expect(
      resolveSharedSplitPreset(legacyRecord as never, groupWithoutPendingId),
    ).toBeNull()
  })

  it('fails closed when an identity is ambiguous in the current expense', () => {
    const group = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-alex-1', 'Alex', 'acct-alex'),
        participant('lp-alex-2', 'Alex', 'acct-alex'),
      ]),
    )
    const record = {
      id: 'preset',
      ownerAccountId: 'acct-alex',
      name: 'Ambiguous',
      target: 'PAID_FOR',
      splitMode: 'EVENLY',
      participants: [
        { identity: 'account:acct-alex', name: 'Alex', shares: 1 },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    expect(resolveSharedSplitPreset(record as never, group)).toBeNull()
  })

  it('updates an existing personal preset in place and rejects invalid percentage totals', () => {
    const group = buildSharedExpenseGroup(
      sharedExpense([
        participant('lp-alex', 'Alex', 'acct-alex'),
        participant('lp-sam', 'Sam', 'acct-sam'),
      ]),
    )
    const created = saveSharedSplitPreset({
      accountId: 'acct-alex',
      group,
      name: 'Initial',
      target: 'PAID_FOR',
      splitMode: 'EVENLY',
      rows: [
        { participant: 'lp-alex', shares: 1 },
        { participant: 'lp-sam', shares: 1 },
      ],
    })
    const updated = saveSharedSplitPreset({
      accountId: 'acct-alex',
      group,
      name: 'Renamed',
      target: 'PAID_FOR',
      splitMode: 'BY_PERCENTAGE',
      rows: [
        { participant: 'lp-alex', shares: 25 },
        { participant: 'lp-sam', shares: 75 },
      ],
      existingId: created.record!.id,
    })

    expect(updated.record).toMatchObject({
      id: created.record!.id,
      name: 'Renamed',
      splitMode: 'BY_PERCENTAGE',
      participants: [{ shares: 2500 }, { shares: 7500 }],
    })
    expect(updated.records).toHaveLength(1)

    expect(
      serializeSharedPresetRows({
        group,
        splitMode: 'BY_PERCENTAGE',
        rows: [
          { participant: 'lp-alex', shares: 10 },
          { participant: 'lp-sam', shares: 10 },
        ],
      }),
    ).toBeNull()
  })
})
