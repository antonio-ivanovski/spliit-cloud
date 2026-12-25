import { beforeEach, describe, expect, it, vi } from 'vitest'

import { NotificationCategory } from '@spliit/domain/notifications'

import '../../test/mocks'
import { prismaMock, sendEmailMock } from '../../test/state'
import {
  assertDeliveryTimeoutOrdering,
  DELIVERY_LEASE_MS,
  PermanentDeliveryError,
  PROVIDER_TIMEOUT_MS,
  SMTP_OPERATION_BUDGET_MS,
  TransientDeliveryError,
} from './delivery-senders'
import { deliverySnapshotV1Schema } from './delivery-snapshot'
import { EmailDeliverySenderImpl } from './email-delivery-sender'
import { PushDeliverySenderImpl } from './push-delivery-sender'

const sendPushMock = vi.hoisted(() => vi.fn(async () => undefined))
const allowUserGeneratedEmailMock = vi.hoisted(() => vi.fn(() => true))
vi.mock('./push', () => ({
  sendPushNotification: sendPushMock,
  isPermanentPushError: (error: unknown) => {
    const statusCode = (error as { statusCode?: number } | null)?.statusCode
    return statusCode === 404 || statusCode === 410
  },
}))
vi.mock('../outbound-email-rate-limit', () => ({
  allowUserGeneratedEmail: allowUserGeneratedEmailMock,
}))

const buildEmailUnsubscribeMetadataMock = vi.hoisted(() =>
  vi.fn(
    async () =>
      null as null | {
        url: string
        headers: { 'List-Unsubscribe': string; 'List-Unsubscribe-Post': string }
        textFooter: string
      },
  ),
)
vi.mock('./unsubscribe', () => ({
  buildEmailUnsubscribeMetadata: buildEmailUnsubscribeMetadataMock,
  createEmailUnsubscribeToken: vi.fn(),
  verifyEmailUnsubscribeToken: vi.fn(),
  getEmailUnsubscribeUrl: vi.fn(),
  getEmailUnsubscribePreviewUrl: vi.fn(),
  previewEmailUnsubscribeToken: vi.fn(),
}))

function buildExpenseCreatedSnapshot() {
  return deliverySnapshotV1Schema.parse({
    version: 1,
    kind: 'expense_created',
    category: NotificationCategory.EXPENSE_CREATED,
    occurredAt: '2026-07-02T12:00:00Z',
    actor: { id: 'acct-alice', name: 'Alice' },
    recipient: { accountId: 'acct-bob', displayName: 'Bob' },
    group: { id: 'grp-1', name: 'Trip', type: 'GROUP' },
    expense: {
      id: 'exp-1',
      description: 'Dinner',
      amount: 4500,
      currencyCode: 'EUR',
    },
    link: 'http://localhost:3000/groups/grp-1/expenses/exp-1',
    date: '2026-07-02',
  })
}

function buildLocalizedExpenseCreatedSnapshot() {
  return deliverySnapshotV1Schema.parse({
    ...buildExpenseCreatedSnapshot(),
    recipient: {
      accountId: 'acct-bob',
      displayName: 'Bob',
      locale: 'de-DE',
      timeZone: 'Europe/Berlin',
    },
  })
}

function buildLocalizedImportSummarySnapshot() {
  return deliverySnapshotV1Schema.parse({
    version: 1,
    kind: 'import_summary',
    category: NotificationCategory.EXPENSE_CREATED,
    occurredAt: '2026-07-02T12:00:00Z',
    actor: { id: 'acct-alice', name: 'Alice' },
    recipient: {
      accountId: 'acct-bob',
      displayName: 'Bob',
      locale: 'de-DE',
    },
    group: { id: 'grp-1', name: 'Trip', type: 'GROUP' },
    link: 'http://localhost:3000/groups/grp-1',
    import: { count: 1234, source: 'CSV' },
    totalAmount: 12345,
    currencyCode: 'EUR',
  })
}

const emailSender = new EmailDeliverySenderImpl()
const pushSender = new PushDeliverySenderImpl()

beforeEach(() => {
  sendEmailMock.mockClear()
  sendPushMock.mockClear()
  buildEmailUnsubscribeMetadataMock.mockReset()
  buildEmailUnsubscribeMetadataMock.mockResolvedValue(null)
  allowUserGeneratedEmailMock.mockReset()
  allowUserGeneratedEmailMock.mockReturnValue(true)
})

describe('EmailDeliverySenderImpl', () => {
  it('renders the template and forwards a single email to sendEmail', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = buildExpenseCreatedSnapshot()

    await emailSender.send({
      deliveryId: 'delivery-1',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const message = sendEmailMock.mock.calls[0][0]
    expect(message.to).toBe('bob@example.com')
    expect(message.subject).toContain('added "Dinner"')
    // Group-scoped phrasing must use the group name, not the recipient's
    // display name, even though both are present on the snapshot.
    expect(message.subject).toContain('Trip')
    expect(message.subject).not.toContain('Bob')
    expect(message.html).toContain('Dinner')
    // Message-ID is platform-controlled: Cloudflare rejects the whole
    // request when callers set it. Delivery correlation travels in an
    // allowed X- header instead.
    expect(message.headers?.['Message-ID']).toBeUndefined()
    expect(message.headers?.['X-Spliit-Delivery-Id']).toBe('delivery-1')
    expect(buildEmailUnsubscribeMetadataMock).not.toHaveBeenCalled()
    expect(allowUserGeneratedEmailMock).not.toHaveBeenCalled()
    expect(message.headers?.['List-Unsubscribe']).toBeUndefined()
  })

  it('formats amounts and date-only fields using the recipient locale', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)

    await emailSender.send({
      deliveryId: 'delivery-localized',
      snapshot: buildLocalizedExpenseCreatedSnapshot(),
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.html).toContain('45,00')
    expect(message.html).toContain('02.07.2026')
  })

  it('formats notification counts in the HTML template too', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)

    await emailSender.send({
      deliveryId: 'delivery-localized-count',
      snapshot: buildLocalizedImportSummarySnapshot(),
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.html).toContain('1.234 expenses')
    expect(message.html).toContain('123,45')
  })

  it('renders the recipient share line when the snapshot carries personal', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      ...buildExpenseCreatedSnapshot(),
      personal: {
        paid: 0,
        owed: 1500,
        currencyCode: 'EUR',
        isSettlement: false,
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-personal',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.text).toContain('You owe')
    expect(message.html).toContain('You owe')
  })

  it('renders the recipient share line for expense_updated snapshots', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'expense_updated',
      category: NotificationCategory.EXPENSE_CHANGED,
      occurredAt: '2026-07-02T12:00:00Z',
      actor: { id: 'acct-alice', name: 'Alice' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: { id: 'grp-1', name: 'Trip', type: 'GROUP' },
      expense: {
        id: 'exp-1',
        description: 'Dinner',
        amount: 5000,
        currencyCode: 'EUR',
      },
      link: 'http://localhost:3000/groups/grp-1/expenses/exp-1',
      changedFields: ['amount'],
      personal: {
        paid: 0,
        owed: 2000,
        currencyCode: 'EUR',
        isSettlement: false,
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-personal-updated',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.text).toContain('You owe')
    expect(message.html).toContain('You owe')
  })

  it('renders lent or borrowed for settlement shares', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      ...buildExpenseCreatedSnapshot(),
      personal: {
        paid: 0,
        owed: 2000,
        currencyCode: 'EUR',
        isSettlement: true,
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-personal-settlement',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.text).toContain('You borrowed')
    expect(message.html).toContain('You borrowed')
  })

  it('addresses the actor as You when they are the recipient', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'alice@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      ...buildExpenseCreatedSnapshot(),
      actor: { id: 'acct-alice', name: 'Alice' },
      recipient: { accountId: 'acct-alice', displayName: 'Alice' },
    })

    await emailSender.send({
      deliveryId: 'delivery-self',
      snapshot,
      recipientAccountId: 'acct-alice',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toContain('You added "Dinner"')
  })

  it('renders category, payers, and member count for enriched expense_created snapshots', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      ...buildExpenseCreatedSnapshot(),
      group: {
        id: 'grp-1',
        name: 'Trip',
        type: 'GROUP',
        displayName: 'Trip',
        memberCount: 4,
      },
      expense: {
        id: 'exp-1',
        description: 'Dinner',
        amount: 4500,
        currencyCode: 'EUR',
        categoryName: 'Dining',
        isSettlement: false,
        paidBy: [{ name: 'Alice', amount: 4500 }],
        paidByOverflowCount: 0,
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-enriched',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.text).toContain('Category: Dining')
    expect(message.text).toContain('Paid by: Alice')
    expect(message.text).toContain('4 members')
    expect(message.html).toContain('Category:')
    expect(message.html).toContain('Dining')
    expect(message.html).toContain('Paid by:')
    expect(message.html).toContain('Alice')
  })

  it('prefers the peer-aware display name over the raw group name', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      ...buildExpenseCreatedSnapshot(),
      group: {
        id: 'grp-1',
        name: 'abc123',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
        memberCount: 2,
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-friend-display',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toContain('your friend ledger with Alice')
    expect(message.subject).not.toContain('abc123')
  })

  it('renders a scheduled group deletion notice with deadline, frozen balances, export guidance, and no unsubscribe metadata', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-02T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
        memberCount: 2,
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'scheduled',
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: 'EUR',
        participants: [
          { name: 'Alice', netBalance: 2500 },
          { name: 'Bob', netBalance: -2500, isSelf: true },
        ],
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-scheduled',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    expect(prismaMock.group.findUnique).not.toHaveBeenCalled()
    expect(buildEmailUnsubscribeMetadataMock).not.toHaveBeenCalled()
    expect(allowUserGeneratedEmailMock).not.toHaveBeenCalled()
    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe(
      '[Spliit Cloud] Deletion scheduled for your friend ledger with Alice',
    )
    for (const body of [message.text, message.html]) {
      expect(body).toContain('Alice scheduled your friend ledger with Alice')
      expect(body).toContain('Jul 9, 2026')
      expect(body).toContain('UTC')
      expect(body).toContain('Alice is owed €25.00')
      expect(body).toContain('You owe €25.00')
      expect(body).toContain(
        'Deleting the friend ledger does not settle these balances',
      )
      expect(body).toContain(
        'The friend ledger is read-only while deletion is pending; either of you can cancel the deletion to record payments before it is permanently removed.',
      )
      expect(body).toContain(
        'The friend ledger is read-only while deletion is pending. Either of you can cancel the deletion from Settings before it runs.',
      )
      expect(body).toContain(
        'Before deletion, you can export the friend ledger',
      )
      expect(body).toContain('from Settings:')
      expect(body).toContain('View friend ledger')
      expect(body).toContain('http://localhost:3000/groups/grp-1')
      expect(body).toContain('http://localhost:3000/groups/grp-1/edit')
      expect(body).not.toContain('The group is read-only')
      expect(body).not.toContain('group settings')
      expect(body).not.toContain('Deleting the group')
      expect(body).not.toContain('admin must cancel')
      expect(body).not.toContain('View the group')
      expect(body).not.toContain('View group')
    }
    expect(message.headers?.['List-Unsubscribe']).toBeUndefined()
  })

  it('renders the final deletion notice with custom currency, balances, and a deleted actor', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-10T08:30:00.000Z',
      actor: null,
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
      },
      link: 'http://localhost:3000/groups',
      event: 'deleted',
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: null,
        currency: 'US$',
        participants: [
          { name: 'Alice', netBalance: 2500 },
          { name: 'Bob', netBalance: -2500, isSelf: true },
        ],
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-final',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe(
      '[Spliit Cloud] Your friend ledger with Alice was permanently deleted',
    )
    expect(message.html).toContain('Friend ledger permanently deleted')
    for (const body of [message.text, message.html]) {
      expect(body).toContain(
        'Your friend ledger with Alice was permanently deleted',
      )
      expect(body).not.toContain('Someone permanently deleted')
      expect(body).not.toContain('Group permanently deleted')
      expect(body).toContain('Balances (US$)')
      expect(body).toContain('Alice is owed US$25.00')
      expect(body).toContain('You owe US$25.00')
      expect(body).toContain(
        'These balances were not settled automatically when the friend ledger was deleted.',
      )
      expect(body).toContain(
        'Settle any outstanding amounts directly with your friend.',
      )
      expect(body).toContain('View your friends')
      expect(body).toContain('http://localhost:3000/groups')
      expect(body).not.toContain('when the group was deleted')
      expect(body).not.toContain('with the other participants')
      expect(body).not.toContain('View your groups')
    }
  })

  it('renders the cancelled deletion notice without balances', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-05T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'cancelled',
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-cancelled',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe(
      '[Spliit Cloud] Deletion cancelled for your friend ledger with Alice',
    )
    for (const body of [message.text, message.html]) {
      expect(body).toContain(
        'Alice cancelled the scheduled deletion of your friend ledger with Alice',
      )
      expect(body).toContain(
        'The friend ledger is active again and nothing was deleted',
      )
      expect(body).toContain('View friend ledger')
      expect(body).toContain('http://localhost:3000/groups/grp-1')
      expect(body).not.toContain('does not settle')
      expect(body).not.toContain('The group is active again')
      expect(body).not.toContain('group settings')
      expect(body).not.toContain('View the group')
      expect(body).not.toContain('View group')
    }
  })

  it('renders an archive-scheduled deletion notice without permanent-deletion claims', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-02T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
        memberCount: 2,
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'scheduled',
      archive: true,
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: 'EUR',
        participants: [
          { name: 'Alice', netBalance: 2500 },
          { name: 'Bob', netBalance: -2500, isSelf: true },
        ],
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-archive-scheduled',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe(
      '[Spliit Cloud] Archival scheduled for your friend ledger with Alice',
    )
    expect(message.html).toContain('Archival scheduled')
    for (const body of [message.text, message.html]) {
      expect(body).toContain(
        'Alice scheduled your friend ledger with Alice to be archived on or after',
      )
      expect(body).toContain(
        'Its shared history and settlements will be preserved.',
      )
      expect(body).toContain(
        'The friend ledger is read-only while archival is pending. Either of you can cancel the archival from Settings before it runs.',
      )
      expect(body).toContain(
        'Archiving the friend ledger does not settle these balances',
      )
      expect(body).toContain('before it is archived.')
      expect(body).toContain(
        'Before archival, you can export the friend ledger',
      )
      expect(body).toContain('View friend ledger')
      expect(body).not.toContain('permanently')
      expect(body).not.toContain('Deletion scheduled')
      expect(body).not.toContain('Deleting the friend ledger')
    }
  })

  it('renders an archive-cancelled deletion notice without permanent-deletion claims', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-05T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'cancelled',
      archive: true,
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-archive-cancelled',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe(
      '[Spliit Cloud] Archival cancelled for your friend ledger with Alice',
    )
    for (const body of [message.text, message.html]) {
      expect(body).toContain(
        'Alice cancelled the scheduled archival of your friend ledger with Alice. The friend ledger is active again and nothing was archived or deleted.',
      )
      expect(body).toContain('View friend ledger')
      expect(body).not.toContain('permanently')
      expect(body).not.toContain('Deletion cancelled')
    }
  })

  it('renders the final archived notice with preserved-history copy and no deletion claim', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-10T08:30:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'archived',
      archive: true,
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: 'EUR',
        participants: [
          { name: 'Alice', netBalance: 2500 },
          { name: 'Bob', netBalance: -2500, isSelf: true },
        ],
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-archive-final',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe(
      '[Spliit Cloud] Your friend ledger with Alice was archived',
    )
    expect(message.html).toContain('Friend ledger archived')
    for (const body of [message.text, message.html]) {
      expect(body).toContain('Alice archived your friend ledger with Alice on')
      expect(body).toContain('Its history and settlements are preserved.')
      expect(body).toContain(
        'These balances were not settled automatically when the friend ledger was archived.',
      )
      expect(body).toContain('View friend ledger')
      expect(body).toContain('http://localhost:3000/groups/grp-1')
      expect(body).not.toContain('permanently deleted')
      expect(body).not.toContain('was deleted')
      expect(body).not.toContain('View your friends')
    }
  })

  it('renders multi-currency balance sections and warns when converted totals are zero', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-02T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'scheduled',
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: 'EUR',
        currency: '€',
        participants: [
          { name: 'Alice', netBalance: 0 },
          { name: 'Bob', netBalance: 0, isSelf: true },
        ],
      },
      currencyBalances: [
        {
          currencyCode: 'EUR',
          currency: '€',
          participants: [
            { name: 'Alice', netBalance: 500 },
            { name: 'Bob', netBalance: -500, isSelf: true },
          ],
        },
        {
          currencyCode: 'USD',
          participants: [
            { name: 'Alice', netBalance: -600 },
            { name: 'Bob', netBalance: 600, isSelf: true },
          ],
        },
      ],
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-multi-currency',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    for (const body of [message.text, message.html]) {
      expect(body).not.toContain('Balances (EUR)')
      expect(body).toContain('Balances in EUR')
      expect(body).toContain('Balances in USD')
      expect(body).not.toContain('You are settled up')
      expect(body).toContain('Alice is owed €5.00')
      expect(body).toContain('You owe €5.00')
      expect(body).toContain('Alice owes $6.00')
      expect(body).toContain('You are owed $6.00')
      expect(body).toContain('does not settle these balances')
    }
  })

  it('keeps converted base balances alongside currency buckets when conversion creates a real debt', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-02T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: 'Trip',
        type: 'GROUP',
        displayName: 'Trip',
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'deleted',
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: 'EUR',
        currency: '€',
        participants: [
          { name: 'Alice', netBalance: 3550 },
          { name: 'Bob', netBalance: -3550, isSelf: true },
        ],
      },
      currencyBalances: [
        {
          currencyCode: 'USD',
          participants: [
            { name: 'Alice', netBalance: -600 },
            { name: 'Bob', netBalance: 600, isSelf: true },
          ],
        },
      ],
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-converted-debt',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.subject).toBe('[Spliit Cloud] Trip was permanently deleted')
    expect(message.html).toContain('Group permanently deleted')
    for (const body of [message.text, message.html]) {
      expect(body).toContain('Balances (EUR, converted)')
      expect(body).toContain('Alice is owed €35.50')
      expect(body).toContain('You owe €35.50')
      expect(body).toContain('Balances in USD')
      expect(body).toContain('Alice owes $6.00')
      expect(body).toContain('You are owed $6.00')
      expect(body).toContain(
        'These balances were not settled automatically when the group was deleted.',
      )
      expect(body).toContain(
        'Settle any outstanding amounts directly with the other participants.',
      )
      expect(body).toContain('View your groups')
      expect(body).toContain('http://localhost:3000/groups/grp-1')
      expect(body).not.toContain('Friend ledger permanently deleted')
      expect(body).not.toContain('with your friend')
      expect(body).not.toContain('View your friends')
    }
  })

  it('does not show the not-settled warning when every balance is zero', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const snapshot = deliverySnapshotV1Schema.parse({
      version: 1,
      kind: 'group_deletion',
      category: 'GROUP_DELETION',
      occurredAt: '2026-07-02T12:00:00.000Z',
      actor: { id: 'acct-alice', name: 'Alice', type: 'ACCOUNT' },
      recipient: { accountId: 'acct-bob', displayName: 'Bob' },
      group: {
        id: 'grp-1',
        name: '',
        type: 'FRIEND',
        displayName: 'your friend ledger with Alice',
      },
      link: 'http://localhost:3000/groups/grp-1',
      event: 'scheduled',
      scheduledDeletionAt: '2026-07-09T12:00:00.000Z',
      balances: {
        currencyCode: 'EUR',
        currency: '€',
        participants: [
          { name: 'Alice', netBalance: 0 },
          { name: 'Bob', netBalance: 0, isSelf: true },
        ],
      },
    })

    await emailSender.send({
      deliveryId: 'delivery-group-deletion-settled',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    for (const body of [message.text, message.html]) {
      expect(body).toContain('Alice is settled up')
      expect(body).toContain('You are settled up')
      expect(body).not.toContain('does not settle these balances')
    }
  })

  it('omits the category and payer rows when the snapshot carries none', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)

    await emailSender.send({
      deliveryId: 'delivery-plain',
      snapshot: buildExpenseCreatedSnapshot(),
      recipientAccountId: 'acct-bob',
    })

    const message = sendEmailMock.mock.calls[0][0]
    expect(message.text).not.toContain('Category:')
    expect(message.text).not.toContain('Paid by:')
    expect(message.html).not.toContain('Category:')
    expect(message.html).not.toContain('Paid by:')
  })

  it('throws PermanentDeliveryError when the account is missing', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null as never)
    const snapshot = buildExpenseCreatedSnapshot()

    await expect(
      emailSender.send({
        deliveryId: 'delivery-2',
        snapshot,
        recipientAccountId: 'acct-missing',
      }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('throws PermanentDeliveryError when the email is not verified', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: false,
    } as never)
    const snapshot = buildExpenseCreatedSnapshot()

    await expect(
      emailSender.send({
        deliveryId: 'delivery-3',
        snapshot,
        recipientAccountId: 'acct-bob',
      }),
    ).rejects.toMatchObject({
      name: 'PermanentDeliveryError',
      code: 'TARGET_GONE',
    })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it.each([
    ['invitation', NotificationCategory.GROUP_INVITE_RECEIVED],
    ['friend_added', NotificationCategory.FRIEND_ADDED],
  ] as const)(
    'enforces user-generated quotas for %s planner emails',
    async (kind, category) => {
      prismaMock.user.findUnique.mockResolvedValue({
        email: 'bob@example.com',
        emailVerified: true,
      } as never)
      allowUserGeneratedEmailMock.mockReturnValue(false)
      const snapshot = deliverySnapshotV1Schema.parse({
        version: 1,
        kind,
        category,
        occurredAt: '2026-07-02T12:00:00Z',
        actor: { id: 'acct-alice', name: 'Alice' },
        recipient: { accountId: 'acct-bob', displayName: 'Bob' },
        group: { id: 'grp-1', name: 'Trip' },
        link: 'http://localhost:3000/groups/grp-1',
        ...(kind === 'invitation'
          ? { inviterName: 'Alice', inviterRole: 'ADMIN' }
          : { friendName: 'Alice' }),
      })

      await emailSender.send({
        deliveryId: `delivery-${kind}`,
        snapshot,
        recipientAccountId: 'acct-bob',
      })

      expect(allowUserGeneratedEmailMock).toHaveBeenCalledWith({
        senderAccountId: 'acct-alice',
        recipientEmail: 'bob@example.com',
        policy:
          kind === 'invitation' ? 'invitation-email' : 'friend-ledger-email',
      })
      expect(sendEmailMock).not.toHaveBeenCalled()
    },
  )

  it('adds RFC 8058 headers and footer when the snapshot opts in to unsubscribe', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    buildEmailUnsubscribeMetadataMock.mockResolvedValue({
      url: 'https://api.example.com/email/unsubscribe?token=abc',
      headers: {
        'List-Unsubscribe':
          '<https://api.example.com/email/unsubscribe?token=abc>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      textFooter:
        '\n\nUnsubscribe from expense_created email notifications: https://api.example.com/email/unsubscribe?token=abc',
    })
    const snapshot = {
      ...buildExpenseCreatedSnapshot(),
      unsubscribeCategory: NotificationCategory.EXPENSE_CREATED,
    }

    await emailSender.send({
      deliveryId: 'delivery-4',
      snapshot,
      recipientAccountId: 'acct-bob',
    })

    expect(buildEmailUnsubscribeMetadataMock).toHaveBeenCalledWith({
      accountId: 'acct-bob',
      category: NotificationCategory.EXPENSE_CREATED,
    })
    const message = sendEmailMock.mock.calls[0][0]
    expect(message.headers?.['List-Unsubscribe']).toBe(
      '<https://api.example.com/email/unsubscribe?token=abc>',
    )
    expect(message.headers?.['List-Unsubscribe-Post']).toBe(
      'List-Unsubscribe=One-Click',
    )
    expect(message.text).toContain('Unsubscribe from expense_created')
  })

  it('classifies SMTP 5xx as PermanentDeliveryError', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    sendEmailMock.mockRejectedValueOnce(
      Object.assign(new Error('mailbox unavailable'), {
        code: 'EENVELOPE',
        responseCode: 550,
      }),
    )

    await expect(
      emailSender.send({
        deliveryId: 'delivery-5',
        snapshot: buildExpenseCreatedSnapshot(),
        recipientAccountId: 'acct-bob',
      }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError)
  })

  it('classifies SMTP 4xx as TransientDeliveryError', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    sendEmailMock.mockRejectedValueOnce(
      Object.assign(new Error('try again'), {
        code: 'ETIMEDOUT',
        responseCode: 421,
      }),
    )

    await expect(
      emailSender.send({
        deliveryId: 'delivery-6',
        snapshot: buildExpenseCreatedSnapshot(),
        recipientAccountId: 'acct-bob',
      }),
    ).rejects.toBeInstanceOf(TransientDeliveryError)
  })

  it('classifies Cloudflare REST 4xx as PermanentDeliveryError', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    sendEmailMock.mockRejectedValueOnce(
      Object.assign(new Error('Cloudflare Email Sending failed (HTTP 403)'), {
        code: 'CF_HTTP_403',
        responseCode: 403,
        provider: 'cloudflare-email',
      }),
    )

    const error = await emailSender
      .send({
        deliveryId: 'delivery-cf-403',
        snapshot: buildExpenseCreatedSnapshot(),
        recipientAccountId: 'acct-bob',
      })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(PermanentDeliveryError)
    if (error instanceof PermanentDeliveryError) {
      expect(error.providerStatus).toBe(403)
    }
  })

  it('classifies dropped recipients as PermanentDeliveryError', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    sendEmailMock.mockRejectedValueOnce(
      Object.assign(new Error('Cloudflare Email Sending dropped recipient'), {
        code: 'CF_PERMANENT_BOUNCE',
        provider: 'cloudflare-email',
      }),
    )

    const error = await emailSender
      .send({
        deliveryId: 'delivery-cf-bounce',
        snapshot: buildExpenseCreatedSnapshot(),
        recipientAccountId: 'acct-bob',
      })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(PermanentDeliveryError)
  })

  it.each([429, 500, 503])(
    'classifies Cloudflare REST %i as TransientDeliveryError',
    async (status) => {
      prismaMock.user.findUnique.mockResolvedValue({
        email: 'bob@example.com',
        emailVerified: true,
      } as never)
      sendEmailMock.mockRejectedValueOnce(
        Object.assign(
          new Error(`Cloudflare Email Sending failed (HTTP ${status})`),
          {
            code: `CF_HTTP_${status}`,
            responseCode: status,
            provider: 'cloudflare-email',
          },
        ),
      )

      await expect(
        emailSender.send({
          deliveryId: `delivery-cf-${status}`,
          snapshot: buildExpenseCreatedSnapshot(),
          recipientAccountId: 'acct-bob',
        }),
      ).rejects.toBeInstanceOf(TransientDeliveryError)
    },
  )

  it('classifies Cloudflare REST network failures as TransientDeliveryError', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    sendEmailMock.mockRejectedValueOnce(
      Object.assign(new Error('Cloudflare Email Sending failed'), {
        code: 'CF_NETWORK',
        provider: 'cloudflare-email',
      }),
    )

    await expect(
      emailSender.send({
        deliveryId: 'delivery-cf-network',
        snapshot: buildExpenseCreatedSnapshot(),
        recipientAccountId: 'acct-bob',
      }),
    ).rejects.toBeInstanceOf(TransientDeliveryError)
  })

  it('redacts long SMTP error messages before throwing', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      email: 'bob@example.com',
      emailVerified: true,
    } as never)
    const longMessage = `line1\nline2\n${'x'.repeat(500)}`
    sendEmailMock.mockRejectedValueOnce(
      Object.assign(new Error(longMessage), {
        code: 'EENVELOPE',
        responseCode: 550,
      }),
    )

    let captured: unknown
    try {
      await emailSender.send({
        deliveryId: 'delivery-7',
        snapshot: buildExpenseCreatedSnapshot(),
        recipientAccountId: 'acct-bob',
      })
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(PermanentDeliveryError)
    if (captured instanceof PermanentDeliveryError) {
      expect(captured.message).not.toContain('\n')
      expect(captured.message.length).toBeLessThanOrEqual(300)
      expect(captured.providerStatus).toBe(550)
    }
  })
})

describe('PushDeliverySenderImpl', () => {
  const pushSnapshot = deliverySnapshotV1Schema.parse({
    version: 1,
    kind: 'expense_created',
    category: NotificationCategory.EXPENSE_CREATED,
    occurredAt: '2026-07-02T12:00:00Z',
    actor: { id: 'acct-alice', name: 'Alice' },
    recipient: { accountId: 'acct-bob', displayName: 'Bob' },
    group: { id: 'grp-1', name: 'Trip', type: 'GROUP' },
    expense: {
      id: 'exp-1',
      description: 'Dinner',
      amount: 4500,
      currencyCode: 'EUR',
    },
    link: 'http://localhost:3000/groups/grp-1/expenses/exp-1',
    date: '2026-07-02',
    push: {
      subscriptionId: 'push-1',
      title: 'Expense added',
      body: 'Alice added Dinner',
      url: 'http://localhost:3000/groups/grp-1/expenses/exp-1',
      tag: 'activity:1',
    },
  })

  it('sends a push payload derived from the snapshot', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)

    await pushSender.send({
      deliveryId: 'delivery-push-1',
      snapshot: pushSnapshot,
      pushSubscriptionId: 'push-1',
    })

    expect(sendPushMock).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: 'https://push.example/abc' }),
      expect.objectContaining({
        title: 'Expense added',
        body: 'Alice added Dinner',
        url: 'http://localhost:3000/groups/grp-1/expenses/exp-1',
        tag: 'activity:1',
        activityId: 'delivery-push-1',
      }),
    )
  })

  it('throws PermanentDeliveryError and deletes the subscription on 404', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    prismaMock.pushSubscription.delete.mockResolvedValue({} as never)
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error('Not Found'), { statusCode: 404 }),
    )

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-2',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      }),
    ).rejects.toMatchObject({
      name: 'PermanentDeliveryError',
      code: 'HTTP_404',
      providerStatus: 404,
    })
    expect(prismaMock.pushSubscription.delete).toHaveBeenCalledWith({
      where: { id: 'push-1' },
    })
  })

  it('throws PermanentDeliveryError and deletes the subscription on 410', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    prismaMock.pushSubscription.delete.mockResolvedValue({} as never)
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error('Gone'), { statusCode: 410 }),
    )

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-3',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      }),
    ).rejects.toMatchObject({
      name: 'PermanentDeliveryError',
      code: 'HTTP_410',
      providerStatus: 410,
    })
    expect(prismaMock.pushSubscription.delete).toHaveBeenCalledWith({
      where: { id: 'push-1' },
    })
  })

  it('still throws PermanentDeliveryError if the conditional delete fails', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    prismaMock.pushSubscription.delete.mockRejectedValue(new Error('db down'))
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error('Not Found'), { statusCode: 404 }),
    )

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-3b',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      }),
    ).rejects.toBeInstanceOf(PermanentDeliveryError)
  })

  it('throws PermanentDeliveryError when the subscription row is missing', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue(null as never)

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-4',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-missing',
      }),
    ).rejects.toMatchObject({
      name: 'PermanentDeliveryError',
      code: 'TARGET_GONE',
    })
    expect(sendPushMock).not.toHaveBeenCalled()
  })

  it('throws TransientDeliveryError on network errors', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    )

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-5',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      }),
    ).rejects.toMatchObject({
      name: 'TransientDeliveryError',
      code: 'ECONNREFUSED',
    })
    expect(prismaMock.pushSubscription.delete).not.toHaveBeenCalled()
  })

  it('throws TransientDeliveryError on HTTP 429 rate limit', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error('rate limited'), { statusCode: 429 }),
    )

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-6',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      }),
    ).rejects.toBeInstanceOf(TransientDeliveryError)
  })

  it('throws TransientDeliveryError on HTTP 503 upstream outage', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error('service unavailable'), { statusCode: 503 }),
    )

    await expect(
      pushSender.send({
        deliveryId: 'delivery-push-7',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      }),
    ).rejects.toBeInstanceOf(TransientDeliveryError)
  })

  it('redacts the error message before throwing', async () => {
    prismaMock.pushSubscription.findUnique.mockResolvedValue({
      id: 'push-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'BNcRdre',
      auth: 'tBHItJI',
    } as never)
    const longMessage = `${'x'.repeat(500)}`
    sendPushMock.mockRejectedValueOnce(
      Object.assign(new Error(longMessage), { code: 'ECONNREFUSED' }),
    )

    let captured: unknown
    try {
      await pushSender.send({
        deliveryId: 'delivery-push-8',
        snapshot: pushSnapshot,
        pushSubscriptionId: 'push-1',
      })
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(TransientDeliveryError)
    if (captured instanceof TransientDeliveryError) {
      expect(captured.message.length).toBeLessThanOrEqual(300)
      expect(captured.message).not.toContain('\n')
    }
  })
})

describe('assertDeliveryTimeoutOrdering', () => {
  it('accepts smtpBudget < lease < expiry', () => {
    expect(() =>
      assertDeliveryTimeoutOrdering({
        providerTimeoutMs: 30_000,
        leaseDurationMs: 120_000,
        jobExpirySeconds: 300,
      }),
    ).not.toThrow()
  })

  it('rejects when the 3-phase SMTP budget >= leaseDurationMs', () => {
    expect(() =>
      assertDeliveryTimeoutOrdering({
        providerTimeoutMs: 60_000,
        leaseDurationMs: 120_000,
        jobExpirySeconds: 300,
      }),
    ).toThrow(/timeout ordering violated/)
  })

  it('rejects leaseDurationMs >= jobExpiry', () => {
    expect(() =>
      assertDeliveryTimeoutOrdering({
        providerTimeoutMs: 30_000,
        leaseDurationMs: 600_000,
        jobExpirySeconds: 300,
      }),
    ).toThrow(/timeout ordering violated/)
  })

  it('exports the documented default constants', () => {
    expect(PROVIDER_TIMEOUT_MS).toBe(30_000)
    expect(SMTP_OPERATION_BUDGET_MS).toBe(90_000)
    expect(DELIVERY_LEASE_MS).toBe(120_000)
    expect(SMTP_OPERATION_BUDGET_MS).toBeLessThan(DELIVERY_LEASE_MS)
    expect(DELIVERY_LEASE_MS).toBeLessThan(300_000)
  })
})
