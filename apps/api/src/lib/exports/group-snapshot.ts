import { type Prisma, prisma } from '@spliit/db'
import type { SplitMode } from '@spliit/domain'
import type {
  SpliitExportDocument,
  SpliitGroupExportSnapshot,
} from '@spliit/domain/export-manifest'

import { isPlaceholderEmail } from '../invitations/display'
import {
  loadSharedSpendingForGroup,
  type SharedSpendingActiveMember,
  type SharedSpendingRecord,
} from '../report/shared-spending'
import { safeArchivePrefix, safeArchiveSegment } from './archive-path'
import type { ExportDocumentRecord, ExportSnapshotDocument } from './types'

const groupExportInclude = {
  ledger: {
    include: {
      participants: {
        orderBy: { id: 'asc' },
        include: {
          groupMember: {
            include: {
              account: { select: { id: true, name: true, email: true } },
            },
          },
          invitations: {
            select: { temporaryName: true, type: true, email: true },
            take: 1,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          },
        },
      },
      recurringExpenseSeries: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      documents: { orderBy: { id: 'asc' } },
      expenses: {
        orderBy: [{ expenseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        include: {
          paidByList: { orderBy: { ledgerParticipantId: 'asc' } },
          paidFor: { orderBy: { ledgerParticipantId: 'asc' } },
          documents: { orderBy: { id: 'asc' } },
          comments: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            include: { authorAccount: { select: { id: true } } },
          },
          items: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            include: {
              paidFor: { orderBy: { ledgerParticipantId: 'asc' } },
            },
          },
          itemizedRemainder: {
            include: {
              paidFor: { orderBy: { ledgerParticipantId: 'asc' } },
            },
          },
        },
      },
    },
  },
  subgroups: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      members: { orderBy: { ledgerParticipantId: 'asc' } },
    },
  },
  splitPresets: {
    orderBy: [{ nameKey: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    include: { participants: { orderBy: { participantId: 'asc' } } },
  },
  budgets: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.GroupInclude

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null
}

function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isSplitMode(value: string): value is SplitMode {
  return (
    value === 'EVENLY' ||
    value === 'BY_SHARES' ||
    value === 'BY_PERCENTAGE' ||
    value === 'BY_AMOUNT' ||
    value === 'ITEMIZED'
  )
}

function toSplitMode(value: string): SplitMode {
  if (isSplitMode(value)) return value
  throw new Error(`Invalid recurring expense split mode: ${value}`)
}

function readLegacyIsReimbursement(template: object): boolean | undefined {
  if (!('isReimbursement' in template)) return undefined
  const value = Reflect.get(template, 'isReimbursement')
  return typeof value === 'boolean' ? value : undefined
}

function byId<T extends { id: string }>(left: T, right: T): number {
  return compareText(left.id, right.id)
}

function byCreatedAtThenId<T extends { id: string; createdAt: Date }>(
  left: T,
  right: T,
): number {
  return (
    left.createdAt.getTime() - right.createdAt.getTime() || byId(left, right)
  )
}

function sorted<T>(values: ReadonlyArray<T>, compare: (a: T, b: T) => number) {
  return [...values].sort(compare)
}

function safeFileName(fileName: string | null): string {
  const cleaned = (fileName ?? 'document')
    .normalize('NFKC')
    .replace(/^\.\.[/\\]/, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .split('')
    .map((character) => (character.charCodeAt(0) <= 0x1f ? '_' : character))
    .join('')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim()
  return cleaned || 'document'
}

export function groupDocumentPath(
  document: ExportDocumentRecord,
  expenseId: string | null,
  archivePrefix = '',
): string {
  const owner = expenseId ? safeArchiveSegment(expenseId) : '_orphans'
  const path = `documents/${owner}/${safeArchiveSegment(document.id, 'document')}__${safeFileName(document.fileName)}`
  const prefix = safeArchivePrefix(archivePrefix)
  return prefix ? `${prefix}/${path}` : path
}

function shareRows(
  rows: ReadonlyArray<{ ledgerParticipantId: string; shares: number }>,
) {
  return sorted(rows, (left, right) =>
    compareText(left.ledgerParticipantId, right.ledgerParticipantId),
  ).map((row) => ({
    participantId: row.ledgerParticipantId,
    shares: row.shares,
  }))
}

function newDocumentEntry(
  document: ExportDocumentRecord,
  expenseId: string | null,
  archivePrefix: string,
): SpliitExportDocument {
  return {
    sourceId: document.id,
    fileName: document.fileName,
    contentType: document.contentType,
    width: document.width,
    height: document.height,
    path: groupDocumentPath(document, expenseId, archivePrefix),
    status: 'MISSING',
    sizeBytes: null,
    sha256: null,
  }
}

function activeSharedMembers(group: {
  friendPairKey?: string | null
  members?: ReadonlyArray<{ accountId: string }>
  ledger: {
    participants: Array<{
      id: string
      groupMember: {
        accountId?: string | null
        status?: string | null
        account?: { id: string } | null
      } | null
    }>
  }
}): SharedSpendingActiveMember[] {
  const fromParticipants = group.ledger.participants.flatMap((participant) => {
    const member = participant.groupMember
    if (!member) return []
    if (member.status != null && member.status !== 'ACTIVE') return []
    const accountId = member.accountId ?? member.account?.id ?? null
    return accountId
      ? [{ accountId, groupLedgerParticipantId: participant.id }]
      : []
  })
  if (fromParticipants.length > 0) return fromParticipants
  const fromMembers = (group.members ?? [])
    .filter((member) => member.accountId)
    .map((member) => ({
      accountId: member.accountId,
      groupLedgerParticipantId: null,
    }))
  if (fromMembers.length > 0) return fromMembers
  const pairAccounts = (group.friendPairKey ?? '')
    .split(':')
    .filter((accountId) => accountId.length > 0)
  return pairAccounts.length === 2
    ? pairAccounts.map((accountId) => ({
        accountId,
        groupLedgerParticipantId: null,
      }))
    : []
}

async function attachSharedExpenses<
  T extends {
    id: string
    groupType: string
    friendPairKey?: string | null
    members?: ReadonlyArray<{ accountId: string }>
    ledger: {
      currency: string
      currencyCode: string | null
      participants: Array<{
        id: string
        groupMember: {
          accountId?: string | null
          status?: string | null
          account?: { id: string } | null
        } | null
      }>
      expenses: Array<{ id: string }>
    } | null
  },
>(
  group: T,
  viewerAccountId: string | undefined,
  client: Prisma.TransactionClient | typeof prisma,
): Promise<T & { sharedExpenses?: SharedSpendingRecord[] }> {
  const ledger = group.ledger
  if (group.groupType !== 'FRIEND' || !ledger || !viewerAccountId) {
    return group
  }
  const shared = await loadSharedSpendingForGroup({
    groupId: group.id,
    groupType: group.groupType,
    ledger,
    viewerAccountId,
    activeMembers: activeSharedMembers({
      ledger,
      friendPairKey: group.friendPairKey,
      members: group.members,
    }),
    client,
    excludeExpenseIds: ledger.expenses.map((expense) => expense.id),
  })
  return shared.records.length > 0
    ? { ...group, sharedExpenses: shared.records }
    : group
}

export async function loadGroupExportSource(
  groupId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  viewerAccountId?: string,
) {
  const group = await client.group.findUnique({
    where: { id: groupId },
    include: groupExportInclude,
  })
  if (!group) return null
  return attachSharedExpenses(group, viewerAccountId, client)
}

export async function loadGroupExportSources(
  groupIds: ReadonlyArray<string>,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  viewerAccountId?: string,
) {
  if (groupIds.length === 0) return []
  const groups = await client.group.findMany({
    where: { id: { in: [...groupIds] } },
    orderBy: { id: 'asc' },
    include: groupExportInclude,
  })
  return Promise.all(
    groups.map((group) => attachSharedExpenses(group, viewerAccountId, client)),
  )
}

export type GroupExportSource = NonNullable<
  Awaited<ReturnType<typeof loadGroupExportSource>>
> & { sharedExpenses?: SharedSpendingRecord[] }
type GroupExportParticipant =
  GroupExportSource['ledger']['participants'][number]

function participantDisplayName(participant: GroupExportParticipant): string {
  return (
    participant.groupMember?.account?.name ??
    participant.invitations[0]?.temporaryName ??
    participant.displayName ??
    'Pending invite'
  )
}

/**
 * Friend ledgers use an internal placeholder for `Group.name`; exports should
 * present the peer-facing name instead. Regular groups keep their explicit name
 * unchanged.
 */
export function groupDisplayNameForViewer(
  group: GroupExportSource,
  viewerAccountId?: string,
): string {
  if (group.groupType !== 'FRIEND' && group.name) return group.name

  const peer = group.ledger.participants.find((participant) => {
    const accountId = participant.groupMember?.account?.id
    return accountId ? accountId !== viewerAccountId : true
  })
  return peer ? participantDisplayName(peer) : group.name || 'Friend ledger'
}

function participantIdentity(participant: GroupExportParticipant) {
  if (participant.groupMember?.account) {
    return {
      kind: 'ACCOUNT' as const,
      accountId: participant.groupMember.account.id,
      name: participant.groupMember.account.name,
      email: isPlaceholderEmail(participant.groupMember.account.email)
        ? null
        : participant.groupMember.account.email || null,
    }
  }
  const invitation = participant.invitations[0]
  if (invitation?.type === 'EMAIL' && !isPlaceholderEmail(invitation.email)) {
    return { kind: 'EMAIL' as const, email: invitation.email }
  }
  return undefined
}

export function createGroupExportSnapshot(
  group: GroupExportSource,
  options: { archivePrefix?: string; viewerAccountId?: string } = {},
): {
  snapshot: SpliitGroupExportSnapshot
  documents: ExportSnapshotDocument[]
} {
  const archivePrefix = options.archivePrefix ?? ''
  const participantByAccountId = new Map(
    group.ledger.participants
      .filter((participant) => participant.groupMember)
      .map((participant) => [
        participant.groupMember!.accountId,
        participant.id,
      ]),
  )

  const documents: ExportSnapshotDocument[] = []
  const mapDocument = (
    document: ExportDocumentRecord,
    expenseId: string | null,
  ) => {
    const entry = newDocumentEntry(document, expenseId, archivePrefix)
    documents.push({ record: document, entry })
    return entry
  }

  const expenses = sorted(group.ledger.expenses, (left, right) => {
    return (
      left.expenseDate.getTime() - right.expenseDate.getTime() ||
      left.createdAt.getTime() - right.createdAt.getTime() ||
      byId(left, right)
    )
  }).map((expense) => ({
    sourceId: expense.id,
    createdAt: expense.createdAt.toISOString(),
    expenseDate: expense.expenseDate.toISOString(),
    expenseTimeZone: expense.expenseTimeZone,
    title: expense.title,
    categoryId: expense.categoryId,
    amount: expense.amount,
    originalAmount: expense.originalAmount,
    originalCurrency: expense.originalCurrency,
    conversionRate: expense.conversionRate,
    conversionSource: expense.conversionSource,
    paidBySplitMode: expense.paidBySplitMode,
    splitMode: expense.splitMode,
    version: expense.version,
    createdByParticipantId: expense.createdByAccountId
      ? (participantByAccountId.get(expense.createdByAccountId) ?? null)
      : null,
    recurringSeriesId: expense.recurringSeriesId,
    recurrenceSequence: expense.recurrenceSequence,
    notes: expense.notes,
    paidByList: shareRows(expense.paidByList),
    paidFor: shareRows(expense.paidFor),
    items: sorted(expense.items, byCreatedAtThenId).map((item) => ({
      sourceId: item.id,
      title: item.title,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: shareRows(item.paidFor),
      notes: item.notes,
      createdAt: item.createdAt.toISOString(),
    })),
    itemizedRemainder: expense.itemizedRemainder
      ? {
          splitMode: expense.itemizedRemainder.splitMode,
          allocationMode: expense.itemizedRemainder.allocationMode,
          paidFor: shareRows(expense.itemizedRemainder.paidFor),
        }
      : null,
    documents: sorted(expense.documents, byId).map((document) =>
      mapDocument(document, expense.id),
    ),
    comments: sorted(expense.comments, byCreatedAtThenId).map((comment) => ({
      sourceId: comment.id,
      authorName: comment.authorName,
      authorParticipantId: comment.authorAccount
        ? (participantByAccountId.get(comment.authorAccount.id) ?? null)
        : null,
      text: comment.text,
      createdAt: comment.createdAt.toISOString(),
    })),
  }))

  const attachedDocumentIds = new Set(
    expenses.flatMap((expense) =>
      expense.documents.map((document) => document.sourceId),
    ),
  )

  const expenseIds = new Set(expenses.map((expense) => expense.sourceId))
  const sharedExpenses: NonNullable<
    SpliitGroupExportSnapshot['sharedExpenses']
  > = []
  if (group.groupType === 'FRIEND' && options.viewerAccountId) {
    const viewerAccountId = options.viewerAccountId
    const seenSharedIds = new Set<string>()
    const records = sorted(group.sharedExpenses ?? [], (left, right) => {
      return (
        left.expense.expenseDate.getTime() -
          right.expense.expenseDate.getTime() ||
        left.expense.createdAt.getTime() - right.expense.createdAt.getTime() ||
        (left.sharedExpenseId < right.sharedExpenseId
          ? -1
          : left.sharedExpenseId > right.sharedExpenseId
            ? 1
            : 0)
      )
    })
    for (const record of records) {
      if (record.groupId != null && record.groupId !== group.id) continue
      if (record.viewerAccountId !== viewerAccountId) continue
      if (
        record.activeParticipantAccountIds &&
        !record.activeParticipantAccountIds.includes(viewerAccountId)
      ) {
        continue
      }
      if (
        expenseIds.has(record.sharedExpenseId) ||
        expenseIds.has(record.expenseId)
      ) {
        continue
      }
      if (seenSharedIds.has(record.sharedExpenseId)) continue
      seenSharedIds.add(record.sharedExpenseId)
      sharedExpenses.push({
        sourceId: record.sharedExpenseId,
        expenseId: record.expenseId,
        title: record.expense.title,
        expenseDate: record.expense.expenseDate.toISOString(),
        expenseTimeZone: record.expense.expenseTimeZone,
        categoryId: record.expense.categoryId,
        amount: record.expense.amount,
        currency: record.ledger.currency,
        currencyCode: record.ledger.currencyCode ?? null,
        originalAmount: record.expense.originalAmount,
        originalCurrency: record.expense.originalCurrency,
        conversionRate: record.expense.conversionRate,
        conversionSource: record.expense.conversionSource,
        splitMode: record.expense.splitMode,
        viewerShare: record.viewerShare,
        viewerPaid: record.viewerPaid,
      })
    }
  }

  const snapshot: SpliitGroupExportSnapshot = {
    complete: true,
    warnings: [],
    group: {
      sourceId: group.id,
      name: group.name,
      information: group.information,
      archived: group.archived,
      groupType: group.groupType,
      subgroupsEnabled: group.subgroupsEnabled,
      emoji: group.emoji,
      color: group.color,
      defaultEntryCurrencyCode: group.defaultEntryCurrencyCode ?? null,
      defaultSettlementView: group.defaultSettlementView,
      createdAt: group.createdAt.toISOString(),
      ledger: {
        sourceId: group.ledger.id,
        currency: group.ledger.currency,
        currencyCode: group.ledger.currencyCode,
        createdAt: group.ledger.createdAt.toISOString(),
      },
    },
    participants: sorted(group.ledger.participants, byId).map(
      (participant) => ({
        sourceId: participant.id,
        kind: participant.kind,
        displayName: participantDisplayName(participant),
        identity: participantIdentity(participant),
        removedAt: iso(participant.removedAt),
        membership: participant.groupMember
          ? {
              role: participant.groupMember.role,
              status: participant.groupMember.status,
              joinedAt: iso(participant.groupMember.joinedAt),
              leftAt: iso(participant.groupMember.leftAt),
              createdAt: participant.groupMember.createdAt.toISOString(),
              updatedAt: participant.groupMember.updatedAt.toISOString(),
            }
          : null,
      }),
    ),
    subgroups: sorted(group.subgroups, byCreatedAtThenId).map((subgroup) => ({
      sourceId: subgroup.id,
      name: subgroup.name,
      createdAt: subgroup.createdAt.toISOString(),
      updatedAt: subgroup.updatedAt.toISOString(),
      participantIds: sorted(subgroup.members, (left, right) =>
        compareText(left.ledgerParticipantId, right.ledgerParticipantId),
      ).map((member) => member.ledgerParticipantId),
    })),
    splitPresets: (group.splitPresets ?? [])
      .filter((preset) => !preset.ownerAccountId)
      .map((preset) => ({
        sourceId: preset.id,
        name: preset.name,
        target: preset.target as 'PAID_BY' | 'PAID_FOR',
        createdAt: preset.createdAt.toISOString(),
        updatedAt: preset.updatedAt.toISOString(),
        splitMode: preset.splitMode as 'EVENLY' | 'BY_SHARES' | 'BY_PERCENTAGE',
        participants: preset.participants.map((row) => ({
          participantId: row.participantId,
          shares: row.shares,
        })),
      })),
    defaultPaidByPresetSourceId: group.defaultPaidByPresetId,
    defaultPaidForPresetSourceId: group.defaultPaidForPresetId,
    budgets: sorted(group.budgets, byCreatedAtThenId).map((budget) => ({
      sourceId: budget.id,
      name: budget.name,
      amount: budget.amount,
      period: budget.period,
      timeZone: budget.timeZone,
      customStartDate: budget.customStartDate
        ? dateOnly(budget.customStartDate)
        : null,
      customEndDate: budget.customEndDate
        ? dateOnly(budget.customEndDate)
        : null,
      categoryScope: budget.categoryScope,
      categoryNodeIds: [...budget.categoryNodeIds].sort(compareText),
      participantScope: budget.participantScope,
      participantIds: [...budget.participantIds].sort(compareText),
      notifyTrending: budget.notifyTrending,
      notifyOver: budget.notifyOver,
      archived: budget.archived,
      archivedAt: iso(budget.archivedAt),
      createdAt: budget.createdAt.toISOString(),
      updatedAt: budget.updatedAt.toISOString(),
    })),
    recurrenceSeries: sorted(
      group.ledger.recurringExpenseSeries,
      byCreatedAtThenId,
    ).map((series) => ({
      sourceId: series.id,
      creatorParticipantId: series.creatorAccountId
        ? (participantByAccountId.get(series.creatorAccountId) ?? null)
        : null,
      timeZone: series.timeZone,
      anchorTimeMinutes: series.anchorTimeMinutes,
      frequency: series.frequency,
      interval: series.interval,
      anchorDate: dateOnly(series.anchorDate),
      anchorSequence: series.anchorSequence,
      nextOccurrenceDate: dateOnly(series.nextOccurrenceDate),
      nextOccurrenceOrdinal: series.nextOccurrenceOrdinal,
      endType: series.endType,
      occurrenceLimit: series.occurrenceLimit,
      endDate: series.endDate ? dateOnly(series.endDate) : null,
      occurrencesCreated: series.occurrencesCreated,
      status: series.status,
      template: {
        title: series.template.title,
        categoryId: series.template.categoryId,
        amount: series.template.amount,
        originalAmount: series.template.originalAmount,
        originalCurrency: series.template.originalCurrency,
        conversionRate: series.template.conversionRate,
        conversionSource: series.template.conversionSource,
        ...(series.template.exactAmount !== undefined
          ? { exactAmount: series.template.exactAmount }
          : {}),
        paidBySplitMode: toSplitMode(series.template.paidBySplitMode),
        paidByList: series.template.paidByList,
        paidFor: series.template.paidFor,
        splitMode: toSplitMode(series.template.splitMode),
        ...(readLegacyIsReimbursement(series.template) !== undefined
          ? {
              isReimbursement: readLegacyIsReimbursement(series.template),
            }
          : {}),
        notes: series.template.notes,
        items: series.template.items.map((item) => ({
          title: item.title,
          unitPrice: item.unitPrice,
          quantity: item.quantity,
          amount: item.amount,
          splitMode: toSplitMode(item.splitMode),
          paidFor: item.paidFor,
        })),
        itemizedRemainder: series.template.itemizedRemainder
          ? {
              splitMode: toSplitMode(
                series.template.itemizedRemainder.splitMode,
              ),
              paidFor: series.template.itemizedRemainder.paidFor,
              allocationMode: series.template.itemizedRemainder.allocationMode,
            }
          : null,
      },
      version: series.version,
      createdAt: series.createdAt.toISOString(),
      updatedAt: series.updatedAt.toISOString(),
    })),
    expenses,
    ...(sharedExpenses.length > 0 ? { sharedExpenses } : {}),
    orphanDocuments: sorted(group.ledger.documents, byId)
      .filter((document) => !attachedDocumentIds.has(document.id))
      .map((document) => mapDocument(document, null)),
  }

  return { snapshot, documents }
}
