import { describe, expect, it } from 'vitest'

import { prismaMock } from '../../../test/state'
import '../../../test/mocks'
import {
  OFFLINE_CONTRACT_VERSION,
  offlineSnapshotOutputSchema,
} from '../../outputs/offline'
import { groupsRouter } from './index'

function makeCaller(accountId: string) {
  return groupsRouter.createCaller({
    auth: {
      session: { id: 'sess-1' },
      user: {
        id: accountId,
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice',
      },
    },
  } as never)
}

type BulkExpenseOpts = {
  id: string
  title?: string
  amount?: number
  expenseDate?: Date
  createdAt?: Date
  categoryId?: string
  splitMode?:
    | 'EVENLY'
    | 'BY_SHARES'
    | 'BY_PERCENTAGE'
    | 'BY_AMOUNT'
    | 'ITEMIZED'
  paidBySplitMode?:
    | 'EVENLY'
    | 'BY_SHARES'
    | 'BY_PERCENTAGE'
    | 'BY_AMOUNT'
    | 'ITEMIZED'
  originalAmount?: number | null
  originalCurrency?: string | null
  conversionRate?: number | null
  conversionSource?: 'EXCHANGE' | 'CUSTOM' | 'EXACT' | null
  paidByShares?: number
  version?: number
  notes?: string | null
  recurrenceSequence?: number | null
  recurringSeriesId?: string | null
  seriesStatus?: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | null
  seriesCreator?: string | null
  documents?: Array<{
    id: string
    fileName: string | null
    contentType: string | null
    width: number | null
    height: number | null
  }>
  items?: Array<{
    id: string
    title: string
    unitPrice: number
    quantity: number
    amount: number
    splitMode?:
      | 'EVENLY'
      | 'BY_SHARES'
      | 'BY_PERCENTAGE'
      | 'BY_AMOUNT'
      | 'ITEMIZED'
  }>
  removedParticipant?: boolean
}

function participantDisplay(id: string, name: string, removed = false) {
  return {
    id,
    displayName: name,
    removedAt: removed ? new Date('2026-01-02T00:00:00Z') : null,
    groupMember: {
      account: { id: `acct-${id}`, name, image: null },
    },
    invitations: [],
  }
}

function bulkRow(
  ledgerId: string,
  payerId: string,
  payeeIds: string[],
  opts: BulkExpenseOpts,
) {
  const payerDisplay = participantDisplay(payerId, `Name-${payerId}`, false)
  const payeeDisplays = payeeIds.map((id) =>
    participantDisplay(
      id,
      `Name-${id}`,
      opts.removedParticipant && id === payeeIds[1],
    ),
  )
  const allDisplays = new Map<string, ReturnType<typeof participantDisplay>>()
  allDisplays.set(payerId, payerDisplay)
  for (const d of payeeDisplays) allDisplays.set(d.id, d)

  const paidByList = [
    {
      ledgerParticipantId: payerId,
      shares: opts.paidByShares ?? opts.amount ?? 1000,
      ledgerParticipant:
        allDisplays.get(payerId) ?? participantDisplay(payerId, payerId),
    },
  ]
  const paidFor = payeeIds.map((id) => ({
    ledgerParticipantId: id,
    shares: 1,
    ledgerParticipant:
      allDisplays.get(id) ?? participantDisplay(id, `Name-${id}`),
  }))

  return {
    id: opts.id,
    ledgerId,
    createdByAccountId: 'acct-self',
    title: opts.title ?? `Expense ${opts.id}`,
    amount: opts.amount ?? 1000,
    createdAt: opts.createdAt ?? new Date('2026-06-01T00:00:00Z'),
    expenseDate: opts.expenseDate ?? new Date('2026-06-01T00:00:00Z'),
    expenseTimeZone: 'UTC',
    categoryId: opts.categoryId ?? 'general',
    splitMode: opts.splitMode ?? 'EVENLY',
    paidBySplitMode: opts.paidBySplitMode ?? 'BY_AMOUNT',
    originalAmount: opts.originalAmount ?? null,
    originalCurrency: opts.originalCurrency ?? null,
    conversionRate: opts.conversionRate ?? null,
    conversionSource: opts.conversionSource ?? null,
    version: opts.version ?? 1,
    notes: opts.notes ?? null,
    recurrenceSequence: opts.recurrenceSequence ?? null,
    recurringSeriesId: opts.recurringSeriesId ?? null,
    fileImportSource: null,
    paidByList,
    paidFor,
    items:
      opts.items ??
      (opts.splitMode === 'ITEMIZED'
        ? [
            {
              id: `item-${opts.id}-1`,
              title: 'Item 1',
              unitPrice: 600,
              quantity: 1,
              amount: 600,
              splitMode: 'EVENLY',
              paidFor: payeeIds.map((id) => ({
                ledgerParticipantId: id,
                shares: 1,
              })),
            },
          ]
        : []),
    itemizedRemainder:
      opts.splitMode === 'ITEMIZED'
        ? {
            splitMode: 'EVENLY',
            allocationMode: 'CUSTOM',
            paidFor: payeeIds.map((id) => ({
              ledgerParticipantId: id,
              shares: 1,
            })),
          }
        : null,
    documents: opts.documents ?? [],
    recurringSeries: opts.recurringSeriesId
      ? {
          id: opts.recurringSeriesId,
          frequency: 'MONTHLY',
          interval: 1,
          endType: 'INDEFINITE',
          occurrenceLimit: null,
          endDate: null,
          status: opts.seriesStatus ?? 'ACTIVE',
          anchorDate: new Date('2026-01-01T00:00:00Z'),
          nextOccurrenceDate: new Date('2026-07-01T00:00:00Z'),
          creatorAccountId: opts.seriesCreator ?? 'acct-self',
        }
      : null,
    _count: { documents: (opts.documents ?? []).length },
  }
}

type SharedExpenseSnapshotFixture = {
  id: string
  ledgerId?: string
  expenseId: string | null
  createdByAccountId?: string | null
  currency?: string
  currencyCode?: string | null
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    name?: string
    image?: string | null
    removedAt?: Date | null
    pendingFriendGroupId?: string | null
  }>
  expense?: ReturnType<typeof bulkRow> | null
}

function setupSnapshotMocks(args: {
  groupId?: string
  ledgerId?: string
  accountId?: string
  role?: 'ADMIN' | 'MEMBER'
  groupType?: 'GROUP' | 'FRIEND'
  pendingInvite?: boolean
  pendingInviteEmail?: string
  pendingInviteTemporaryName?: string | null
  pendingInviteLabel?: string | null
  archived?: boolean
  subgroupsEnabled?: boolean
  sharedExpenses?: SharedExpenseSnapshotFixture[]
  sharedComments?: Array<{
    id: string
    expenseId: string
    authorAccountId: string | null
    authorName: string
    authorImage?: string | null
    text: string
    createdAt?: Date
  }>
  bulkRows?: ReturnType<typeof bulkRow>[]
  totalCount?: number
  seriesRowsById?: Map<
    string,
    Array<{ id: string; recurrenceSequence: number | null }>
  >
  comments?: Array<{
    id: string
    expenseId: string
    authorAccountId: string | null
    authorName: string
    authorImage?: string | null
    text: string
    createdAt?: Date
  }>
  budgets?: Array<{
    id: string
    groupId?: string
    ledgerId?: string
    name?: string
    amount?: number
    period?: 'WEEKLY' | 'MONTHLY' | 'YEARLY' | 'CUSTOM'
    timeZone?: string
    customStartDate?: Date | null
    customEndDate?: Date | null
    categoryScope?: 'ALL' | 'SELECTED'
    categoryNodeIds?: string[]
    participantScope?: 'ALL' | 'SELECTED'
    participantIds?: string[]
    notifyTrending?: boolean
    notifyOver?: boolean
    archived?: boolean
    createdByAccountId?: string
    createdAt?: Date
  }>
  presets?: Array<{
    id: string
    name?: string
    nameKey?: string
    scopeKey?: string
    ownerAccountId?: string | null
    target?: 'PAID_BY' | 'PAID_FOR'
    splitMode?: 'EVENLY' | 'BY_SHARES' | 'BY_PERCENTAGE'
    participantIds?: string[]
    createdAt?: Date
  }>
  snapshotSubgroups?: Array<{
    id: string
    name: string
    participantIds: string[]
  }>
  preference?: {
    paidByDefaultMode?: 'INHERIT' | 'PRESET' | 'NEUTRAL'
    paidByDefaultPresetId?: string | null
    paidForDefaultMode?: 'INHERIT' | 'PRESET' | 'NEUTRAL'
    paidForDefaultPresetId?: string | null
  } | null
  activities?: Array<{
    id: string
    time?: Date
    type?: string
    actorType?: string | null
    actorId?: string | null
    subjectType?: string | null
    subjectId?: string | null
  }>
  activityTotalCount?: number
}) {
  const groupId = args.groupId ?? 'grp-1'
  const ledgerId = args.ledgerId ?? 'ledger-1'
  const accountId = args.accountId ?? 'acct-self'
  const bulkRows = args.bulkRows ?? []
  const totalCount = args.totalCount ?? bulkRows.length

  const member = {
    id: 'gm-self',
    groupId,
    accountId,
    role: args.role ?? 'MEMBER',
    status: 'ACTIVE',
    ledgerParticipant: { id: 'lp-self' },
  }
  const groupType = args.groupType ?? 'GROUP'
  const pendingInvite = args.pendingInvite ?? false
  const pendingInvitation = pendingInvite
    ? {
        id: 'gm-inv-pending',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        groupId,
        type: 'EMAIL' as const,
        email: args.pendingInviteEmail ?? 'pending@example.com',
        temporaryName:
          args.pendingInviteTemporaryName === undefined
            ? 'Pending Sam'
            : args.pendingInviteTemporaryName,
        label: args.pendingInviteLabel ?? null,
        role: 'MEMBER' as const,
        status: 'PENDING' as const,
        acceptedAt: null,
        revokedAt: null,
        expiresAt: null,
        ledgerParticipantId: 'lp-pending',
      }
    : null
  const memberRow = {
    id: 'gm-self',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    groupId,
    accountId,
    role: args.role ?? 'MEMBER',
    status: 'ACTIVE',
    joinedAt: new Date('2026-01-01T00:00:00Z'),
    leftAt: null,
    account: { id: accountId, name: 'Alice', image: null },
    ledgerParticipant: {
      id: 'lp-self',
      ledgerId,
      groupMemberId: 'gm-self',
      kind: 'ACCOUNT_MEMBER',
      displayName: null,
      removedAt: null,
    },
  }
  const otherMemberRow = {
    id: 'gm-other',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    groupId,
    accountId: 'acct-other',
    role: 'MEMBER',
    status: 'ACTIVE',
    joinedAt: new Date('2026-01-01T00:00:00Z'),
    leftAt: null,
    account: { id: 'acct-other', name: 'Bob', image: null },
    ledgerParticipant: {
      id: 'lp-other',
      ledgerId,
      groupMemberId: 'gm-other',
      kind: 'ACCOUNT_MEMBER',
      displayName: null,
      removedAt: null,
    },
  }
  const groupRow = {
    id: groupId,
    ledgerId,
    groupType,
    archived: args.archived ?? false,
    subgroupsEnabled: args.subgroupsEnabled ?? false,
    friendPairKey:
      groupType === 'FRIEND' && !pendingInvite ? `acct-self:acct-other` : null,
    ledger: { id: ledgerId, currency: '$', currencyCode: 'USD' },
    members: pendingInvite
      ? [{ accountId, ledgerParticipant: { id: 'lp-self' } }]
      : [
          { accountId, ledgerParticipant: { id: 'lp-self' } },
          { accountId: 'acct-other', ledgerParticipant: { id: 'lp-other' } },
        ],
    invitations: pendingInvitation ? [pendingInvitation] : [],
  }
  const fullGroup = {
    id: groupId,
    name: 'Trip',
    information: null,
    archived: args.archived ?? false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    groupType,
    defaultSettlementView: 'DIRECT',
    ledgerId,
    friendPairKey:
      groupType === 'FRIEND' && !pendingInvite ? `acct-self:acct-other` : null,
    ledger: {
      id: ledgerId,
      currency: '$',
      currencyCode: 'USD',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    },
    members: pendingInvite ? [memberRow] : [memberRow, otherMemberRow],
    invitations: pendingInvitation ? [pendingInvitation] : [],
  }

  prismaMock.groupMember.findUnique.mockResolvedValue(member as never)
  prismaMock.group.findUnique.mockImplementation(async (query: unknown) => {
    const q = query as {
      include?: { members?: unknown; ledger?: unknown }
    }
    if (q.include?.members) return fullGroup as never
    return groupRow as never
  })
  prismaMock.groupInvitation.findMany.mockResolvedValue(
    (pendingInvitation
      ? [
          {
            ...pendingInvitation,
            ledgerParticipant: { id: 'lp-pending', displayName: null },
          },
        ]
      : []) as never,
  )
  prismaMock.ledgerParticipant.findMany.mockImplementation(
    async (query: unknown) => {
      const q = query as {
        where?: { kind?: unknown; id?: { in?: string[] } }
      }
      if (q.where?.kind) return [] as never
      const ids = q.where?.id?.in ?? ['lp-self', 'lp-other']
      return ids.map((id: string) => ({
        id,
        displayName: `Name-${id}`,
        removedAt: null,
        groupMember: {
          account: { id: `acct-${id}`, name: `Name-${id}`, image: null },
        },
        invitations: [],
      })) as never
    },
  )
  prismaMock.accountGroupPreference.findMany.mockResolvedValue([] as never)
  const membershipRows = [
    {
      groupId,
      role: args.role ?? 'MEMBER',
      ledgerParticipant: { id: 'lp-self' },
      group: {
        id: groupId,
        name: 'Trip',
        information: null,
        archived: args.archived ?? false,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        groupType,
        friendPairKey: null,
        offlineContentRevision: 7n,
        ledger: {
          id: ledgerId,
          currency: '$',
          currencyCode: 'USD',
          _count: { participants: 2 },
        },
        _count: { members: 2 },
        members: [
          { account: { id: accountId, name: 'Alice', image: null } },
          { account: { id: 'acct-other', name: 'Bob', image: null } },
        ],
      },
    },
  ]
  prismaMock.groupMember.findMany.mockResolvedValue(membershipRows as never)
  prismaMock.group.findMany.mockImplementation(async (query: unknown) => {
    const q = query as { select?: Record<string, unknown> }
    if (q.select && 'invitations' in q.select) {
      return (
        pendingInvitation
          ? [
              {
                id: groupId,
                invitations: [
                  {
                    type: pendingInvitation.type,
                    email: pendingInvitation.email,
                    temporaryName: pendingInvitation.temporaryName,
                    label: pendingInvitation.label,
                  },
                ],
              },
            ]
          : []
      ) as never
    }
    return membershipRows as never
  })

  prismaMock.expense.count.mockResolvedValue(totalCount as never)
  // New snapshot sections default to empty; individual tests override via
  // the fixture params above.
  const toCommentRow = (comment: {
    id: string
    expenseId: string
    authorAccountId: string | null
    authorName: string
    authorImage?: string | null
    text: string
    createdAt?: Date
  }) => ({
    id: comment.id,
    expenseId: comment.expenseId,
    authorAccountId: comment.authorAccountId,
    authorName: comment.authorName,
    authorAccount:
      comment.authorImage !== undefined ? { image: comment.authorImage } : null,
    text: comment.text,
    createdAt: comment.createdAt ?? new Date('2026-06-02T00:00:00Z'),
  })
  prismaMock.expenseComment.findMany.mockImplementation(
    async (query: unknown) => {
      const q = query as {
        where?: { expenseId?: { in?: string[] } }
      }
      if (q.where?.expenseId?.in) {
        const ids = new Set(q.where.expenseId.in)
        return (args.sharedComments ?? [])
          .filter((comment) => ids.has(comment.expenseId))
          .map(toCommentRow) as never
      }
      return (args.comments ?? []).map(toCommentRow) as never
    },
  )
  prismaMock.sharedExpense.findMany.mockImplementation(
    async (query: unknown) => {
      const q = query as { select?: Record<string, unknown> }
      // Balance projection query includes fxSnapshots; detail query does not.
      if (q.select && 'fxSnapshots' in q.select) return [] as never
      return (args.sharedExpenses ?? []).map((row) => {
        const ledgerIdValue = row.ledgerId ?? `${groupId}-shared-ledger`
        return {
          id: row.id,
          ledgerId: ledgerIdValue,
          expenseId: row.expenseId,
          createdByAccountId: row.createdByAccountId ?? accountId,
          ledger: {
            currency: row.currency ?? '$',
            currencyCode: row.currencyCode ?? 'USD',
          },
          participants: row.participants.map((participant) => ({
            id: `${row.id}-${participant.ledgerParticipantId}`,
            ledgerParticipantId: participant.ledgerParticipantId,
            accountId: participant.accountId,
            pendingFriendGroupId: participant.pendingFriendGroupId ?? null,
            removedAt: participant.removedAt ?? null,
            account: participant.accountId
              ? {
                  id: participant.accountId,
                  name: participant.name ?? participant.accountId,
                  image: participant.image ?? null,
                }
              : null,
            ledgerParticipant: {
              id: participant.ledgerParticipantId,
              displayName: participant.name ?? null,
            },
          })),
          expense:
            row.expense ??
            (row.expenseId === null
              ? null
              : bulkRow(ledgerIdValue, 'lp-shared-1', ['lp-shared-1'], {
                  id: row.expenseId,
                })),
        }
      }) as never
    },
  )

  prismaMock.groupBudget.findMany.mockResolvedValue(
    (args.budgets ?? []).map((budget) => ({
      id: budget.id,
      groupId: budget.groupId ?? groupId,
      ledgerId: budget.ledgerId ?? ledgerId,
      name: budget.name ?? 'Groceries',
      amount: budget.amount ?? 50000,
      period: budget.period ?? 'MONTHLY',
      timeZone: budget.timeZone ?? 'UTC',
      customStartDate: budget.customStartDate ?? null,
      customEndDate: budget.customEndDate ?? null,
      categoryScope: budget.categoryScope ?? 'ALL',
      categoryNodeIds: budget.categoryNodeIds ?? [],
      participantScope: budget.participantScope ?? 'ALL',
      participantIds: budget.participantIds ?? [],
      notifyTrending: budget.notifyTrending ?? false,
      notifyOver: budget.notifyOver ?? false,
      archived: budget.archived ?? false,
      archivedAt: null,
      createdByAccountId: budget.createdByAccountId ?? accountId,
      createdAt: budget.createdAt ?? new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    })) as never,
  )
  prismaMock.splitPreset.findMany.mockImplementation(async (query: unknown) => {
    const all = (args.presets ?? []).map((preset) => ({
      id: preset.id,
      name: preset.name ?? `Preset ${preset.id}`,
      nameKey: preset.nameKey ?? preset.id,
      scopeKey: preset.scopeKey ?? 'GROUP',
      ownerAccountId: preset.ownerAccountId ?? null,
      createdAt: preset.createdAt ?? new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      target: preset.target ?? 'PAID_FOR',
      splitMode: preset.splitMode ?? 'EVENLY',
      participants: (preset.participantIds ?? ['lp-self', 'lp-other']).map(
        (participantId) => ({ participantId, shares: 1 }),
      ),
    }))
    // Honor the viewer's where clause like the database would: shared
    // presets plus only the requesting account's personal presets.
    const q = query as {
      where?: { OR?: Array<Record<string, unknown>> }
    }
    if (!q.where?.OR) return all as never
    return all.filter((preset) =>
      q.where!.OR!.some(
        (condition) =>
          (condition.ownerAccountId ?? null) ===
            (preset.ownerAccountId ?? null) &&
          condition.scopeKey === preset.scopeKey,
      ),
    ) as never
  })
  prismaMock.accountGroupPreference.findUnique.mockResolvedValue(
    (args.preference === undefined ? null : args.preference) as never,
  )
  prismaMock.subgroup.findMany.mockResolvedValue(
    (args.snapshotSubgroups ?? []).map((subgroup) => ({
      id: subgroup.id,
      name: subgroup.name,
      members: subgroup.participantIds.map((ledgerParticipantId) => ({
        ledgerParticipantId,
      })),
    })) as never,
  )
  const activityRows = (args.activities ?? []).map((activity, index) => ({
    id: activity.id,
    ledgerId,
    time:
      activity.time ?? new Date(Date.UTC(2026, 5, 10 - (index % 10), 12, 0, 0)),
    visibleInGroupFeed: true,
    type: activity.type ?? 'EXPENSE_CREATED',
    actorType: activity.actorType ?? null,
    actorId: activity.actorId ?? null,
    subjectType: activity.subjectType ?? null,
    subjectId: activity.subjectId ?? null,
    data: null,
  }))
  prismaMock.activity.count.mockResolvedValue(
    (args.activityTotalCount ?? activityRows.length) as never,
  )
  prismaMock.activity.findMany.mockResolvedValue(activityRows as never)

  prismaMock.expense.findMany.mockImplementation(async (query: unknown) => {
    const q = query as {
      where?: {
        ledgerId?: string | { in?: string[] }
        recurringSeriesId?: string | { in?: string[] }
      }
      select?: Record<string, unknown>
      orderBy?: unknown
      cursor?: { id: string }
      take?: number
    }
    if (q.where?.recurringSeriesId) {
      const filter = q.where.recurringSeriesId as string | { in?: string[] }
      if (typeof filter === 'string') {
        const rows = args.seriesRowsById?.get(filter) ?? []
        return rows as never
      }
      const ids = filter.in ?? []
      const allRows = ids.flatMap((seriesId) => {
        const rows = args.seriesRowsById?.get(seriesId) ?? []
        return rows.map((row) => ({ ...row, recurringSeriesId: seriesId }))
      })
      return allRows as never
    }
    if (q.orderBy) {
      const start = q.cursor
        ? bulkRows.findIndex((row) => row.id === q.cursor?.id) + 1
        : 0
      return bulkRows.slice(
        start,
        q.take === undefined ? undefined : start + q.take,
      ) as never
    }
    if (q.select && 'version' in q.select) {
      return bulkRows as never
    }
    // Budget summary windows (groupExpenseListCardSelect: id + expenseDate +
    // recurrenceSequence, no version, no orderBy) reuse the bulk rows, which
    // carry every field the summary projection needs.
    if (
      q.select &&
      'recurrenceSequence' in q.select &&
      !('version' in q.select)
    ) {
      return bulkRows as never
    }
    if (q.select && 'ledgerId' in q.select && !('id' in q.select)) {
      return bulkRows.map((row) => ({
        ledgerId: row.ledgerId,
        amount: row.amount,
        createdAt: row.createdAt,
        splitMode: row.splitMode,
        paidBySplitMode: row.paidBySplitMode,
        originalAmount: row.originalAmount,
        originalCurrency: row.originalCurrency,
        conversionRate: row.conversionRate,
        conversionSource: row.conversionSource,
        paidByList: row.paidByList.map((p) => ({
          ledgerParticipantId: p.ledgerParticipantId,
          shares: p.shares,
        })),
        paidFor: row.paidFor.map((p) => ({
          ledgerParticipantId: p.ledgerParticipantId,
          shares: p.shares,
        })),
        items: [],
        itemizedRemainder: null,
      })) as never
    }
    return bulkRows.map((row) => ({
      id: row.id,
      ledgerId: row.ledgerId,
      amount: row.amount,
      splitMode: row.splitMode,
      paidBySplitMode: row.paidBySplitMode,
      originalAmount: row.originalAmount,
      originalCurrency: row.originalCurrency,
      conversionRate: row.conversionRate,
      conversionSource: row.conversionSource,
      paidByList: row.paidByList.map((p) => ({
        ledgerParticipantId: p.ledgerParticipantId,
        shares: p.shares,
      })),
      paidFor: row.paidFor.map((p) => ({
        ledgerParticipantId: p.ledgerParticipantId,
        shares: p.shares,
      })),
      items: [],
      itemizedRemainder: null,
    })) as never
  })

  return { groupId, ledgerId, accountId, bulkRows }
}

describe('groups.offlineSnapshot content', () => {
  it('returns an empty snapshot with coherent MEMBER viewer', async () => {
    setupSnapshotMocks({ bulkRows: [] })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.schemaVersion).toBe(OFFLINE_CONTRACT_VERSION)
    expect(result.accountId).toBe('acct-self')
    expect(result.groupId).toBe('grp-1')
    // Same RepeatableRead inputs as the catalog entry: content revision 7,
    // no preference row, so the snapshot token matches the catalog token.
    expect(result.revision).toBe(`o${OFFLINE_CONTRACT_VERSION}.c7.v0`)
    expect(result.capturedAt).toBeInstanceOf(Date)
    expect(result.totalCount).toBe(0)
    expect(result.downloadedCount).toBe(0)
    expect(result.hasMore).toBe(false)
    expect(result.truncatedAt).toBeNull()
    expect(result.expenses).toEqual([])
    expect(result.group.viewer.source).toBe('MEMBER')
    expect(result.group.group.defaultSettlementView).toBe('DIRECT')
    expect(result.group.currentMember?.status).toBe('ACTIVE')
    expect(result.group.currentInvitation).toBeNull()
    expect(result.group.linkInviteState).toBeNull()
    expect(result.group.hasSavedView).toBe(false)
    expect(result.overview.access).toBe('MEMBER')
    expect(result.overview.viewKey).toBeNull()
    expect(result.overview.lastOpenedAt).toBeNull()
    expect(result.balances.balances).toEqual({})
  })

  it('exposes no document URLs or tokens', async () => {
    const rows = [
      bulkRow('ledger-1', 'lp-self', ['lp-self', 'lp-other'], {
        id: 'exp-1',
        documents: [
          {
            id: 'doc-1',
            fileName: 'receipt.jpg',
            contentType: 'image/jpeg',
            width: 800,
            height: 600,
          },
        ],
      }),
    ]
    setupSnapshotMocks({ bulkRows: rows })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.expenses).toHaveLength(1)
    expect(result.expenses[0].detail.documents).toEqual([
      {
        id: 'doc-1',
        fileName: 'receipt.jpg',
        contentType: 'image/jpeg',
        width: 800,
        height: 600,
      },
    ])
    expect(result.expenses[0].list.documentCount).toBe(1)
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('https://')
    expect(serialized).not.toContain('presigned')
    expect(serialized).not.toContain('"url"')
    expect(serialized).not.toContain('viewKey":"secret')
    expect(serialized).not.toContain('tokenHash')
  })

  it('preserves removed participants, itemized splits, and multi-currency conversion', async () => {
    const rows = [
      bulkRow('ledger-1', 'lp-self', ['lp-self', 'lp-other'], {
        id: 'exp-itemized',
        splitMode: 'ITEMIZED',
        removedParticipant: true,
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self', 'lp-other'], {
        id: 'exp-fx',
        title: 'Euro dinner',
        amount: 1100,
        originalAmount: 1000,
        originalCurrency: 'EUR',
        conversionRate: 1.1,
        conversionSource: 'EXCHANGE',
      }),
    ]
    setupSnapshotMocks({ bulkRows: rows })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.expenses).toHaveLength(2)
    const itemized = result.expenses.find((e) => e.list.id === 'exp-itemized')!
    expect(itemized.list.splitMode).toBe('ITEMIZED')
    expect(itemized.detail.items.length).toBeGreaterThan(0)
    expect(itemized.detail.itemizedRemainder).not.toBeNull()

    const fx = result.expenses.find((e) => e.list.id === 'exp-fx')!
    expect(fx.list.originalAmount).toBe(1000)
    expect(fx.list.originalCurrency).toBe('EUR')
    expect(fx.list.conversionRate).toBe(1.1)
    expect(fx.detail.originalCurrency).toBe('EUR')
  })

  it('snapshots direct settlements for ledger and native-currency buckets', async () => {
    const rows = [
      bulkRow('ledger-1', 'lp-a', ['lp-b'], {
        id: 'exp-chain-1',
        amount: 100,
      }),
      bulkRow('ledger-1', 'lp-b', ['lp-c'], {
        id: 'exp-chain-2',
        amount: 100,
      }),
      bulkRow('ledger-1', 'lp-d', ['lp-e'], {
        id: 'exp-fx',
        amount: 1100,
        originalAmount: 1000,
        originalCurrency: 'EUR',
        conversionRate: 1.1,
        conversionSource: 'EXCHANGE',
        paidByShares: 1000,
      }),
    ]
    setupSnapshotMocks({ bulkRows: rows })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.balances.suggestedSettlements).not.toEqual(
      result.balances.directSettlements,
    )
    expect(result.balances.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 100 },
      { from: 'lp-c', to: 'lp-b', amount: 100 },
      { from: 'lp-e', to: 'lp-d', amount: 1100 },
    ])
    const usdBucket = result.balances.currencyBalances.find(
      (bucket) => bucket.currencyCode === 'USD',
    )
    expect(usdBucket).toMatchObject({
      directSettlements: [
        { from: 'lp-b', to: 'lp-a', amount: 100 },
        { from: 'lp-c', to: 'lp-b', amount: 100 },
      ],
      suggestedSettlements: [{ from: 'lp-c', to: 'lp-a', amount: 100 }],
    })
    const eurBucket = result.balances.currencyBalances.find(
      (bucket) => bucket.currencyCode === 'EUR',
    )
    expect(eurBucket).toMatchObject({
      directSettlements: [{ from: 'lp-e', to: 'lp-d', amount: 1000 }],
      suggestedSettlements: [{ from: 'lp-e', to: 'lp-d', amount: 1000 }],
    })

    const parsed = offlineSnapshotOutputSchema.safeParse(result)
    expect(parsed.success).toBe(true)
  })

  it('builds recurrence neighbors without N+1 and excludes null sequences', async () => {
    const rows = [
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-seq-1',
        recurrenceSequence: 1,
        recurringSeriesId: 'series-1',
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-seq-2',
        recurrenceSequence: 2,
        recurringSeriesId: 'series-1',
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-seq-3',
        recurrenceSequence: 3,
        recurringSeriesId: 'series-1',
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-null',
        recurrenceSequence: null,
        recurringSeriesId: 'series-1',
      }),
    ]
    setupSnapshotMocks({
      bulkRows: rows,
      seriesRowsById: new Map([
        [
          'series-1',
          [
            { id: 'exp-seq-1', recurrenceSequence: 1 },
            { id: 'exp-seq-2', recurrenceSequence: 2 },
            { id: 'exp-seq-3', recurrenceSequence: 3 },
            { id: 'exp-null', recurrenceSequence: null },
          ],
        ],
      ]),
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    const byId = new Map(result.expenses.map((e) => [e.detail.id, e.detail]))
    expect(byId.get('exp-seq-1')).toMatchObject({
      previousExpenseId: null,
      nextExpenseId: 'exp-seq-2',
    })
    expect(byId.get('exp-seq-2')).toMatchObject({
      previousExpenseId: 'exp-seq-1',
      nextExpenseId: 'exp-seq-3',
    })
    expect(byId.get('exp-seq-3')).toMatchObject({
      previousExpenseId: 'exp-seq-2',
      nextExpenseId: null,
    })
    expect(byId.get('exp-null')).toMatchObject({
      previousExpenseId: null,
      nextExpenseId: null,
    })
    for (const entry of result.expenses) {
      expect(entry.list.id).toBe(entry.detail.id)
    }
    expect(new Set(result.expenses.map((e) => e.list.id)).size).toBe(4)
  })

  it('downloads complete history across multiple database pages', async () => {
    const bulkRows = Array.from({ length: 600 }, (_, index) => {
      const n = 600 - index
      const id = `exp-${String(n).padStart(4, '0')}`
      return bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id,
        title: `Expense ${n}`,
        expenseDate: new Date(
          `2026-01-${String((n % 28) + 1).padStart(2, '0')}T00:00:00Z`,
        ),
        createdAt: new Date(1_700_000_000_000 + n * 1000),
      })
    })
    bulkRows.sort((a, b) => {
      const dateDiff = b.expenseDate.getTime() - a.expenseDate.getTime()
      if (dateDiff !== 0) return dateDiff
      const createdDiff = b.createdAt.getTime() - a.createdAt.getTime()
      if (createdDiff !== 0) return createdDiff
      return b.id.localeCompare(a.id)
    })
    setupSnapshotMocks({ bulkRows, totalCount: 600 })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.totalCount).toBe(600)
    expect(result.downloadedCount).toBe(600)
    expect(result.hasMore).toBe(false)
    expect(result.truncatedAt).toBeNull()
    expect(result.expenses).toHaveLength(600)
    for (let i = 1; i < result.expenses.length; i++) {
      const prev = result.expenses[i - 1].list
      const curr = result.expenses[i].list
      const prevKey = `${prev.expenseDate.getTime()}:${prev.createdAt.getTime()}:${prev.id}`
      const currKey = `${curr.expenseDate.getTime()}:${curr.createdAt.getTime()}:${curr.id}`
      expect(prevKey >= currKey).toBe(true)
    }
  })

  it('returns all 400 expenses with hasMore=false when under the cap', async () => {
    const bulkRows = Array.from({ length: 400 }, (_, i) =>
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: `exp-${String(i).padStart(4, '0')}`,
        expenseDate: new Date(1_700_000_000_000 + i * 1000),
        createdAt: new Date(1_700_000_000_000 + i * 1000),
      }),
    )
    bulkRows.sort((a, b) => {
      const dateDiff = b.expenseDate.getTime() - a.expenseDate.getTime()
      if (dateDiff !== 0) return dateDiff
      const createdDiff = b.createdAt.getTime() - a.createdAt.getTime()
      if (createdDiff !== 0) return createdDiff
      return b.id.localeCompare(a.id)
    })
    setupSnapshotMocks({ bulkRows, totalCount: 400 })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.totalCount).toBe(400)
    expect(result.downloadedCount).toBe(400)
    expect(result.hasMore).toBe(false)
    expect(result.truncatedAt).toBeNull()
  })

  it('fetches recurrence neighbors with a single bulk query across series', async () => {
    const rows = [
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-a1',
        recurrenceSequence: 1,
        recurringSeriesId: 'series-a',
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-a2',
        recurrenceSequence: 2,
        recurringSeriesId: 'series-a',
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-b1',
        recurrenceSequence: 1,
        recurringSeriesId: 'series-b',
      }),
      bulkRow('ledger-1', 'lp-self', ['lp-self'], {
        id: 'exp-b2',
        recurrenceSequence: null,
        recurringSeriesId: 'series-b',
      }),
    ]
    setupSnapshotMocks({
      bulkRows: rows,
      seriesRowsById: new Map([
        [
          'series-a',
          [
            { id: 'exp-a1', recurrenceSequence: 1 },
            { id: 'exp-a2', recurrenceSequence: 2 },
          ],
        ],
        [
          'series-b',
          [
            { id: 'exp-b1', recurrenceSequence: 1 },
            { id: 'exp-b2', recurrenceSequence: null },
          ],
        ],
      ]),
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    const byId = new Map(result.expenses.map((e) => [e.detail.id, e.detail]))
    expect(byId.get('exp-a1')).toMatchObject({
      previousExpenseId: null,
      nextExpenseId: 'exp-a2',
    })
    expect(byId.get('exp-a2')).toMatchObject({
      previousExpenseId: 'exp-a1',
      nextExpenseId: null,
    })
    expect(byId.get('exp-b1')).toMatchObject({
      previousExpenseId: null,
      nextExpenseId: null,
    })
    expect(byId.get('exp-b2')).toMatchObject({
      previousExpenseId: null,
      nextExpenseId: null,
    })

    const seriesCalls = prismaMock.expense.findMany.mock.calls
      .map((call) => call[0] as unknown as never as Record<string, never>)
      .map(
        (args) =>
          args as unknown as {
            where?: { recurringSeriesId?: unknown }
            select?: Record<string, unknown>
          },
      )
      .filter((args) => args.where?.recurringSeriesId !== undefined)
    expect(seriesCalls).toHaveLength(1)
    expect(seriesCalls[0]!.where).toEqual({
      recurringSeriesId: {
        in: expect.arrayContaining(['series-a', 'series-b']),
      },
    })
    expect(
      (seriesCalls[0]!.where as { recurringSeriesId: { in: string[] } })
        .recurringSeriesId.in,
    ).toHaveLength(2)
    expect(seriesCalls[0]!.select).toMatchObject({
      id: true,
      recurrenceSequence: true,
      recurringSeriesId: true,
    })
  })

  it('queries capped expenses with newest-first ordering and ledger count filter', async () => {
    setupSnapshotMocks({ bulkRows: [], totalCount: 0 })

    await makeCaller('acct-self').offlineSnapshot({ groupId: 'grp-1' })

    expect(prismaMock.expense.count).toHaveBeenCalledWith({
      where: { ledgerId: 'ledger-1' },
    })
    const bulkCalls = prismaMock.expense.findMany.mock.calls
      .map((call) => call[0] as unknown as Record<string, unknown>)
      .filter((args) => args['orderBy'] !== undefined)
    expect(bulkCalls.length).toBeGreaterThan(0)
    const bulkCall = bulkCalls[0]! as {
      where: unknown
      orderBy: unknown
      take: unknown
    }
    expect(bulkCall.where).toEqual({ ledgerId: 'ledger-1' })
    expect(bulkCall.orderBy).toEqual([
      { expenseDate: 'desc' },
      { createdAt: 'desc' },
      { id: 'desc' },
    ])
    expect(bulkCall.take).toBe(500)
  })

  it('scopes snapshot catalog base to the requested group only', async () => {
    setupSnapshotMocks({ bulkRows: [] })

    await makeCaller('acct-self').offlineSnapshot({ groupId: 'grp-1' })

    const memberCalls = prismaMock.groupMember.findMany.mock.calls.map(
      (call) => call[0] as unknown as { where?: Record<string, unknown> },
    )
    expect(memberCalls.length).toBeGreaterThan(0)
    for (const args of memberCalls) {
      expect(args.where).toMatchObject({
        accountId: 'acct-self',
        groupId: 'grp-1',
      })
    }

    const preferenceCalls =
      prismaMock.accountGroupPreference.findMany.mock.calls.map(
        (call) => call[0] as unknown as { where?: Record<string, unknown> },
      )
    expect(preferenceCalls.length).toBeGreaterThan(0)
    for (const args of preferenceCalls) {
      expect(args.where).toMatchObject({
        accountId: 'acct-self',
        groupId: 'grp-1',
      })
    }

    const financialCalls = prismaMock.expense.findMany.mock.calls
      .map(
        (call) =>
          call[0] as unknown as {
            where?: { ledgerId?: unknown; recurringSeriesId?: unknown }
            select?: Record<string, unknown>
            orderBy?: unknown
            cursor?: { id: string }
            take?: number
          },
      )
      .filter(
        (args) =>
          args.where?.recurringSeriesId === undefined &&
          args.orderBy === undefined &&
          args.select !== undefined &&
          'ledgerId' in args.select,
      )
    expect(financialCalls.length).toBeGreaterThan(0)
    for (const args of financialCalls) {
      expect(args.where?.ledgerId).toBe('ledger-1')
    }
  })

  it('attaches the full comment history to each expense detail', async () => {
    setupSnapshotMocks({
      bulkRows: [
        bulkRow('ledger-1', 'lp-self', ['lp-self', 'lp-other'], {
          id: 'exp-1',
        }),
      ],
      comments: [
        {
          id: 'cmt-1',
          expenseId: 'exp-1',
          authorAccountId: 'acct-other',
          authorName: 'Bob',
          text: 'First!',
          createdAt: new Date('2026-06-02T00:00:00Z'),
        },
        {
          id: 'cmt-2',
          expenseId: 'exp-1',
          authorAccountId: 'acct-self',
          authorName: 'Alice',
          text: 'Agreed',
          createdAt: new Date('2026-06-03T00:00:00Z'),
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    const detail = result.expenses[0]!.detail
    expect(detail.comments).toHaveLength(2)
    // Oldest first, matching the live list ordering.
    expect(detail.comments.map((comment) => comment.id)).toEqual([
      'cmt-1',
      'cmt-2',
    ])
    expect(detail.comments[0]).toMatchObject({
      body: 'First!',
      author: { accountId: 'acct-other', name: 'Bob', image: null },
      canDelete: false,
    })
    expect(detail.comments[1]).toMatchObject({
      body: 'Agreed',
      author: { accountId: 'acct-self', name: 'Alice', image: null },
      canDelete: true,
    })
    for (const comment of detail.comments) {
      expect(Object.keys(comment).sort()).toEqual(
        ['author', 'body', 'canDelete', 'createdAt', 'id'].sort(),
      )
    }
  })

  it('rejects comments that reference unknown expenses', async () => {
    setupSnapshotMocks({
      bulkRows: [bulkRow('ledger-1', 'lp-self', ['lp-self'], { id: 'exp-1' })],
      comments: [
        {
          id: 'cmt-orphan',
          expenseId: 'exp-unknown',
          authorAccountId: 'acct-other',
          authorName: 'Bob',
          text: 'Lost',
        },
      ],
    })

    await expect(
      makeCaller('acct-self').offlineSnapshot({ groupId: 'grp-1' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' })
  })

  it('snapshots budgets with server-computed summaries', async () => {
    setupSnapshotMocks({
      bulkRows: [
        bulkRow('ledger-1', 'lp-self', ['lp-self', 'lp-other'], {
          id: 'exp-1',
          amount: 10000,
          expenseDate: new Date('2026-06-15T00:00:00Z'),
        }),
      ],
      budgets: [
        {
          id: 'bud-1',
          period: 'CUSTOM',
          customStartDate: new Date('2026-06-01T00:00:00Z'),
          customEndDate: new Date('2026-06-30T00:00:00Z'),
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.budgets).toHaveLength(1)
    const budget = result.budgets[0]!
    expect(budget.id).toBe('bud-1')
    expect(budget.groupId).toBe('grp-1')
    expect(budget.summary.limit).toBe(50000)
    expect(budget.summary.used).toBeGreaterThan(0)
    expect(budget.summary.history).toBeDefined()
    expect(budget.permissions).toMatchObject({
      canEdit: true,
      canArchive: true,
      canDelete: true,
    })
  })

  it('snapshots shared and personal split presets with defaults', async () => {
    setupSnapshotMocks({
      bulkRows: [],
      role: 'ADMIN',
      presets: [
        { id: 'preset-shared', nameKey: 'shared', scopeKey: 'GROUP' },
        {
          id: 'preset-personal',
          nameKey: 'personal',
          scopeKey: 'ACCOUNT:acct-self',
          ownerAccountId: 'acct-self',
        },
        {
          id: 'preset-other',
          nameKey: 'other',
          scopeKey: 'ACCOUNT:acct-other',
          ownerAccountId: 'acct-other',
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    // Only shared presets and the viewer's own personal presets are stored;
    // another account's personal preset never enters the snapshot.
    expect(result.splitPresets.presets.map((preset) => preset.id)).toEqual([
      'preset-personal',
      'preset-shared',
    ])
    expect(result.splitPresets.presets.map((preset) => preset.scope)).toEqual([
      'PERSONAL',
      'SHARED',
    ])
    expect(result.splitPresets.canManageShared).toBe(true)
    expect(result.splitPresets.groupDefaults).toEqual({
      paidByPresetId: null,
      paidForPresetId: null,
    })
  })

  it('snapshots subgroup definitions with the enabled flag', async () => {
    setupSnapshotMocks({
      bulkRows: [],
      subgroupsEnabled: true,
      snapshotSubgroups: [
        {
          id: 'sg-1',
          name: 'Trip crew',
          participantIds: ['lp-self', 'lp-other'],
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.subgroups).toEqual({
      enabled: true,
      subgroups: [
        {
          id: 'sg-1',
          name: 'Trip crew',
          participantIds: ['lp-self', 'lp-other'],
        },
      ],
    })
  })

  it('snapshots the recent activity window with a has-more disclosure', async () => {
    setupSnapshotMocks({
      bulkRows: [],
      activities: [{ id: 'act-1' }, { id: 'act-2' }],
      activityTotalCount: 5,
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.activities.map((activity) => activity.id)).toEqual([
      'act-1',
      'act-2',
    ])
    expect(result.activityTotalCount).toBe(5)
    expect(result.activityHasMore).toBe(true)
  })

  it('marks the activity window complete when fully downloaded', async () => {
    setupSnapshotMocks({ bulkRows: [] })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.activities).toEqual([])
    expect(result.activityTotalCount).toBe(0)
    expect(result.activityHasMore).toBe(false)
    expect(result.budgets).toEqual([])
    expect(result.splitPresets.presets).toEqual([])
    expect(result.subgroups).toEqual({ enabled: false, subgroups: [] })
  })

  it('snapshots authorized shared-expense details and comments for friend ledgers', async () => {
    const sharedExpense = {
      id: 'shared-1',
      expenseId: 'shared-exp-1',
      createdByAccountId: 'acct-self',
      participants: [
        { ledgerParticipantId: 'lp-shared-self', accountId: 'acct-self' },
        {
          ledgerParticipantId: 'lp-shared-peer',
          accountId: 'acct-other',
          name: 'Bob',
        },
      ],
      expense: bulkRow(
        'shared-ledger-1',
        'lp-shared-self',
        ['lp-shared-self', 'lp-shared-other'],
        {
          id: 'shared-exp-1',
          title: 'Shared dinner',
          amount: 2400,
          documents: [
            {
              id: 'doc-shared',
              fileName: 'receipt.jpg',
              contentType: 'image/jpeg',
              width: 800,
              height: 600,
            },
          ],
        },
      ),
    }
    setupSnapshotMocks({
      groupType: 'FRIEND',
      sharedExpenses: [
        sharedExpense,
        sharedExpense,
        {
          id: 'shared-unauthorized',
          expenseId: 'shared-exp-unauthorized',
          participants: [
            {
              ledgerParticipantId: 'lp-removed-self',
              accountId: 'acct-self',
              removedAt: new Date('2026-01-01T00:00:00Z'),
            },
            {
              ledgerParticipantId: 'lp-other',
              accountId: 'acct-other',
            },
          ],
        },
        {
          id: 'shared-draft',
          expenseId: null,
          participants: [
            { ledgerParticipantId: 'lp-shared-self', accountId: 'acct-self' },
            { ledgerParticipantId: 'lp-shared-peer', accountId: 'acct-other' },
          ],
        },
      ],
      sharedComments: [
        {
          id: 'shared-cmt-1',
          expenseId: 'shared-exp-1',
          authorAccountId: 'acct-other',
          authorName: 'Bob',
          text: 'Paid cash',
          createdAt: new Date('2026-06-02T00:00:00Z'),
        },
        {
          id: 'shared-cmt-2',
          expenseId: 'shared-exp-1',
          authorAccountId: 'acct-self',
          authorName: 'Alice',
          text: 'Thanks!',
          createdAt: new Date('2026-06-03T00:00:00Z'),
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.sharedExpenses).toHaveLength(1)
    const shared = result.sharedExpenses[0]!
    expect(shared).toMatchObject({
      id: 'shared-1',
      expenseId: 'shared-exp-1',
      currency: '$',
      currencyCode: 'USD',
      isDraft: false,
      createdByAccountId: 'acct-self',
    })
    expect(shared.participants).toEqual([
      {
        id: 'lp-shared-self',
        accountId: 'acct-self',
        name: 'acct-self',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'lp-shared-peer',
        accountId: 'acct-other',
        name: 'Bob',
        image: null,
        removed: false,
        pending: false,
      },
    ])
    expect(shared.expense).toMatchObject({
      id: 'shared-exp-1',
      title: 'Shared dinner',
      amount: 2400,
      createdByAccountId: 'acct-self',
    })
    expect(shared.expense?.documents).toEqual([
      {
        id: 'doc-shared',
        fileName: 'receipt.jpg',
        contentType: 'image/jpeg',
        width: 800,
        height: 600,
      },
    ])
    expect(shared.comments.map((comment) => comment.id)).toEqual([
      'shared-cmt-1',
      'shared-cmt-2',
    ])
    expect(shared.comments[0]).toMatchObject({
      body: 'Paid cash',
      author: { accountId: 'acct-other', name: 'Bob', image: null },
      canDelete: false,
    })
    expect(shared.comments[1]).toMatchObject({
      body: 'Thanks!',
      author: { accountId: 'acct-self', name: 'Alice', image: null },
      canDelete: true,
    })
    expect(shared.activities).toEqual([])
    expect(JSON.stringify(result)).not.toContain('https://')

    const detailCall = prismaMock.sharedExpense.findMany.mock.calls
      .map(
        (call) =>
          call[0] as {
            where?: unknown
            select?: Record<string, unknown>
          },
      )
      .find((args) => !(args.select && 'fxSnapshots' in args.select))
    expect(detailCall?.where).toEqual({
      expenseId: { not: null },
      AND: [
        { participants: { some: { accountId: 'acct-self', removedAt: null } } },
        {
          OR: [
            {
              participants: {
                some: { accountId: { in: ['acct-other'] }, removedAt: null },
              },
            },
          ],
        },
      ],
    })
  })

  it('keeps shared-expense details empty for non-friend groups', async () => {
    setupSnapshotMocks({ groupType: 'GROUP', sharedExpenses: [] })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.sharedExpenses).toEqual([])
    expect(prismaMock.sharedExpense.findMany).not.toHaveBeenCalled()
  })

  it('snapshots pending-invite shared expenses with minimized fields', async () => {
    setupSnapshotMocks({
      groupType: 'FRIEND',
      pendingInvite: true,
      sharedExpenses: [
        {
          id: 'shared-pending',
          expenseId: 'shared-pending-exp',
          participants: [
            {
              ledgerParticipantId: 'lp-shared-self',
              accountId: 'acct-self',
            },
            {
              ledgerParticipantId: 'lp-shared-pending',
              accountId: null,
              name: 'Pending Sam',
              pendingFriendGroupId: 'grp-1',
            },
          ],
          expense: bulkRow(
            'pending-shared-ledger',
            'lp-shared-self',
            ['lp-shared-self', 'lp-shared-pending'],
            {
              id: 'shared-pending-exp',
              title: 'Pending dinner',
              documents: [
                {
                  id: 'doc-pending',
                  fileName: 'receipt.png',
                  contentType: 'image/png',
                  width: 100,
                  height: 200,
                  url: 'https://private.example.com/receipt.png',
                } as never,
              ],
            },
          ),
        },
        // Unrelated peer/pending participants must never enter this
        // pending-invite snapshot even though the viewer participates.
        {
          id: 'shared-unrelated',
          expenseId: 'shared-unrelated-exp',
          participants: [
            {
              ledgerParticipantId: 'lp-shared-self',
              accountId: 'acct-self',
            },
            {
              ledgerParticipantId: 'lp-shared-other-pending',
              accountId: null,
              name: 'Other Pending',
              pendingFriendGroupId: 'grp-other',
            },
          ],
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.sharedExpenses).toHaveLength(1)
    const shared = result.sharedExpenses[0]!
    expect(shared.participants).toEqual([
      {
        id: 'lp-shared-self',
        accountId: 'acct-self',
        name: 'acct-self',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'lp-shared-pending',
        accountId: null,
        name: 'Pending Sam',
        image: null,
        removed: false,
        pending: true,
      },
    ])
    expect(Object.keys(shared.participants[1]!).sort()).toEqual(
      ['accountId', 'id', 'image', 'name', 'pending', 'removed'].sort(),
    )
    expect(shared.expense?.documents).toEqual([
      {
        id: 'doc-pending',
        fileName: 'receipt.png',
        contentType: 'image/png',
        width: 100,
        height: 200,
      },
    ])
    const serialized = JSON.stringify(shared)
    expect(serialized).not.toContain('https://')
    expect(serialized).not.toContain('pending@example.com')
    expect(serialized).not.toContain('pendingFriendGroupId')
    expect(serialized).not.toContain('fxSnapshots')

    const detailCall = prismaMock.sharedExpense.findMany.mock.calls
      .map(
        (call) =>
          call[0] as {
            where?: unknown
            select?: Record<string, unknown>
          },
      )
      .find((args) => !(args.select && 'fxSnapshots' in args.select))
    expect(detailCall?.where).toMatchObject({
      AND: [
        { participants: { some: { accountId: 'acct-self', removedAt: null } } },
        {
          OR: [
            {
              participants: {
                some: { pendingFriendGroupId: 'grp-1', removedAt: null },
              },
            },
          ],
        },
      ],
    })
  })

  it('replaces legacy pending invite emails in offline shared expenses', async () => {
    const legacyEmail = 'legacy-pending-offline@test.example'
    setupSnapshotMocks({
      groupType: 'FRIEND',
      pendingInvite: true,
      pendingInviteEmail: legacyEmail,
      pendingInviteTemporaryName: null,
      sharedExpenses: [
        {
          id: 'shared-legacy-pending',
          expenseId: 'shared-legacy-pending-exp',
          participants: [
            {
              ledgerParticipantId: 'lp-shared-self',
              accountId: 'acct-self',
            },
            {
              ledgerParticipantId: 'lp-shared-pending',
              accountId: null,
              name: legacyEmail,
              pendingFriendGroupId: 'grp-1',
            },
          ],
          expense: bulkRow(
            'pending-shared-ledger',
            'lp-shared-self',
            ['lp-shared-self', 'lp-shared-pending'],
            {
              id: 'shared-legacy-pending-exp',
              title: 'Legacy pending dinner',
            },
          ),
        },
      ],
    })

    const result = await makeCaller('acct-self').offlineSnapshot({
      groupId: 'grp-1',
    })

    expect(result.sharedExpenses).toHaveLength(1)
    expect(
      result.sharedExpenses[0]!.participants.find(
        (participant) => participant.id === 'lp-shared-pending',
      ),
    ).toMatchObject({
      accountId: null,
      name: 'Pending invite',
      pending: true,
    })
    expect(JSON.stringify(result.sharedExpenses)).not.toContain(legacyEmail)
  })
})
