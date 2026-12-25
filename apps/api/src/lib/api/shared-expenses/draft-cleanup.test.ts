import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const uploadMocks = vi.hoisted(() => ({
  deleteS3Object: vi.fn(),
}))

vi.mock('../../../routes/upload', () => uploadMocks)

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import { runSharedExpenseDraftCleanup } from './draft-cleanup'

const NOW = new Date('2026-12-25T12:00:00.000Z')
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function staleDraft() {
  return new Date(NOW.getTime() - RETENTION_MS - 60_000)
}

describe('runSharedExpenseDraftCleanup', () => {
  beforeEach(() => {
    uploadMocks.deleteS3Object.mockReset()
    uploadMocks.deleteS3Object.mockResolvedValue(undefined)
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.sharedExpense.findMany.mockResolvedValue([])
    prismaMock.sharedExpense.findUnique.mockResolvedValue(null)
    prismaMock.sharedExpense.delete.mockResolvedValue({} as never)
    prismaMock.ledger.delete.mockResolvedValue({} as never)
    prismaMock.expenseDocument.findMany.mockResolvedValue([])
    prismaMock.expenseDocument.deleteMany.mockResolvedValue({ count: 0 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('locks, rechecks, and cleanly expires a stale draft with its ledger documents', async () => {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      { id: 'draft-1' },
    ] as never)
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'draft-1',
      ledgerId: 'ledger-draft',
      expenseId: null,
      updatedAt: staleDraft(),
    } as never)
    prismaMock.expenseDocument.findMany.mockResolvedValue([
      { url: 'https://cdn.example/documents/a.pdf' },
      { url: 'https://cdn.example/documents/a.pdf' },
      { url: 'https://cdn.example/documents/b.pdf' },
    ] as never)
    prismaMock.expenseDocument.deleteMany.mockResolvedValue({ count: 3 })

    await expect(runSharedExpenseDraftCleanup(NOW)).resolves.toEqual({
      due: 1,
      expired: 1,
      skipped: 0,
      failed: 0,
    })

    const cutoff = new Date(NOW.getTime() - RETENTION_MS)
    expect(prismaMock.sharedExpense.findMany).toHaveBeenCalledWith({
      where: { expenseId: null, updatedAt: { lte: cutoff } },
      select: { id: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: 100,
    })
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prismaMock.sharedExpense.findUnique).toHaveBeenCalledWith({
      where: { id: 'draft-1' },
      select: {
        id: true,
        ledgerId: true,
        expenseId: true,
        updatedAt: true,
      },
    })
    expect(prismaMock.expenseDocument.findMany).toHaveBeenCalledWith({
      where: { ledgerId: 'ledger-draft' },
      select: { url: true },
    })
    expect(prismaMock.expenseDocument.deleteMany).toHaveBeenCalledWith({
      where: { ledgerId: 'ledger-draft' },
    })
    expect(prismaMock.sharedExpense.delete).toHaveBeenCalledWith({
      where: { id: 'draft-1' },
    })
    expect(prismaMock.ledger.delete).toHaveBeenCalledWith({
      where: { id: 'ledger-draft' },
    })
    expect(uploadMocks.deleteS3Object).toHaveBeenCalledTimes(2)
    expect(uploadMocks.deleteS3Object).toHaveBeenNthCalledWith(
      1,
      'https://cdn.example/documents/a.pdf',
    )
    expect(uploadMocks.deleteS3Object).toHaveBeenNthCalledWith(
      2,
      'https://cdn.example/documents/b.pdf',
    )

    const lockOrder = prismaMock.$queryRaw.mock.invocationCallOrder[0]!
    const reloadOrder =
      prismaMock.sharedExpense.findUnique.mock.invocationCallOrder[0]!
    const readDocumentsOrder =
      prismaMock.expenseDocument.findMany.mock.invocationCallOrder[0]!
    const deleteDocumentsOrder =
      prismaMock.expenseDocument.deleteMany.mock.invocationCallOrder[0]!
    const deleteSharedExpenseOrder =
      prismaMock.sharedExpense.delete.mock.invocationCallOrder[0]!
    const deleteLedgerOrder =
      prismaMock.ledger.delete.mock.invocationCallOrder[0]!
    const deleteObjectOrder =
      uploadMocks.deleteS3Object.mock.invocationCallOrder[0]!
    expect(lockOrder).toBeLessThan(reloadOrder)
    expect(reloadOrder).toBeLessThan(readDocumentsOrder)
    expect(readDocumentsOrder).toBeLessThan(deleteDocumentsOrder)
    expect(deleteDocumentsOrder).toBeLessThan(deleteSharedExpenseOrder)
    expect(deleteSharedExpenseOrder).toBeLessThan(deleteLedgerOrder)
    expect(deleteLedgerOrder).toBeLessThan(deleteObjectOrder)
  })

  it('skips drafts published, touched, or removed after candidate selection', async () => {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      { id: 'published' },
      { id: 'touched' },
      { id: 'missing' },
    ] as never)
    prismaMock.sharedExpense.findUnique
      .mockResolvedValueOnce({
        id: 'published',
        ledgerId: 'ledger-published',
        expenseId: 'published',
        updatedAt: staleDraft(),
      } as never)
      .mockResolvedValueOnce({
        id: 'touched',
        ledgerId: 'ledger-touched',
        expenseId: null,
        updatedAt: NOW,
      } as never)
      .mockResolvedValueOnce(null)

    await expect(runSharedExpenseDraftCleanup(NOW)).resolves.toEqual({
      due: 3,
      expired: 0,
      skipped: 3,
      failed: 0,
    })

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(3)
    expect(prismaMock.expenseDocument.findMany).not.toHaveBeenCalled()
    expect(prismaMock.expenseDocument.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.sharedExpense.delete).not.toHaveBeenCalled()
    expect(prismaMock.ledger.delete).not.toHaveBeenCalled()
    expect(uploadMocks.deleteS3Object).not.toHaveBeenCalled()
  })

  it('keeps processing the bounded page when one draft transaction fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      { id: 'draft-bad' },
      { id: 'draft-good' },
    ] as never)
    prismaMock.$queryRaw
      .mockRejectedValueOnce(new Error('lock timeout'))
      .mockResolvedValue([])
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'draft-good',
      ledgerId: 'ledger-good',
      expenseId: null,
      updatedAt: staleDraft(),
    } as never)

    await expect(runSharedExpenseDraftCleanup(NOW)).resolves.toEqual({
      due: 2,
      expired: 1,
      skipped: 0,
      failed: 1,
    })

    expect(prismaMock.sharedExpense.delete).toHaveBeenCalledWith({
      where: { id: 'draft-good' },
    })
    expect(warn).toHaveBeenCalledWith(
      '[shared-expenses] failed to expire an abandoned draft',
    )
  })

  it('logs S3 cleanup failures without exposing attachment URLs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      { id: 'draft-1' },
    ] as never)
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'draft-1',
      ledgerId: 'ledger-draft',
      expenseId: null,
      updatedAt: staleDraft(),
    } as never)
    prismaMock.expenseDocument.findMany.mockResolvedValue([
      {
        url: 'https://cdn.example/documents/secret.pdf?X-Amz-Signature=TOPSECRET',
      },
    ] as never)
    prismaMock.expenseDocument.deleteMany.mockResolvedValue({ count: 1 })
    uploadMocks.deleteS3Object.mockRejectedValue(
      new Error('failed https://cdn.example/documents/secret.pdf?TOPSECRET'),
    )

    await expect(runSharedExpenseDraftCleanup(NOW)).resolves.toEqual({
      due: 1,
      expired: 1,
      skipped: 0,
      failed: 0,
    })

    expect(warn).toHaveBeenCalledWith(
      '[shared-expenses] failed to delete an expired draft document',
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain('TOPSECRET')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret.pdf')
  })
})
