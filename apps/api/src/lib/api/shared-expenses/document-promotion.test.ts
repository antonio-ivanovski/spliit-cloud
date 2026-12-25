import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../test/mocks'

const uploadMocks = vi.hoisted(() => ({
  deleteS3Object: vi.fn(),
  promoteUploadedDocument: vi.fn(),
  promoteUploadedDocumentDetailed: vi.fn(),
}))

vi.mock('../../../routes/upload', () => uploadMocks)

import { promoteSharedExpenseUpdateDocuments } from './mutations'

describe('promoteSharedExpenseUpdateDocuments', () => {
  beforeEach(() => {
    uploadMocks.deleteS3Object.mockReset()
    uploadMocks.promoteUploadedDocument.mockReset()
    uploadMocks.promoteUploadedDocumentDetailed.mockReset()
    uploadMocks.deleteS3Object.mockResolvedValue(undefined)
  })

  it('promotes without deleting tmp sources and reports cleanup lists', async () => {
    uploadMocks.promoteUploadedDocumentDetailed.mockImplementation(
      async (url: string) => {
        if (url.endsWith('/a.jpg')) {
          return {
            url: 'https://cdn.example/documents/a.jpg',
            created: true,
            sourceKey: 'tmp/a.jpg',
          }
        }
        return {
          url: 'https://cdn.example/documents/b.jpg',
          created: false,
          sourceKey: 'tmp/b.jpg',
        }
      },
    )

    const result = await promoteSharedExpenseUpdateDocuments([
      { id: 'a', url: 'https://cdn.example/tmp/a.jpg' },
      { id: 'b', url: 'https://cdn.example/tmp/b.jpg' },
    ])

    expect(uploadMocks.promoteUploadedDocumentDetailed).toHaveBeenNthCalledWith(
      1,
      'https://cdn.example/tmp/a.jpg',
      { deleteSource: false },
    )
    expect(uploadMocks.promoteUploadedDocumentDetailed).toHaveBeenNthCalledWith(
      2,
      'https://cdn.example/tmp/b.jpg',
      { deleteSource: false },
    )
    expect(result.documents).toEqual([
      { id: 'a', url: 'https://cdn.example/documents/a.jpg' },
      { id: 'b', url: 'https://cdn.example/documents/b.jpg' },
    ])
    expect(result.createdPermanentUrls).toEqual([
      'https://cdn.example/documents/a.jpg',
    ])
    expect(result.temporarySourceUrls).toEqual([
      'https://cdn.example/tmp/a.jpg',
      'https://cdn.example/tmp/b.jpg',
    ])
    expect(uploadMocks.deleteS3Object).not.toHaveBeenCalled()
  })

  it('cleans up created permanent objects on partial batch failure and leaves sources', async () => {
    uploadMocks.promoteUploadedDocumentDetailed.mockImplementation(
      async (url: string) => {
        if (url.endsWith('/fail.jpg')) {
          throw new Error('copy failed')
        }
        if (url.endsWith('/converged.jpg')) {
          return {
            url: 'https://cdn.example/documents/converged.jpg',
            created: false,
            sourceKey: 'tmp/converged.jpg',
          }
        }
        return {
          url: url.replace('/tmp/', '/documents/'),
          created: true,
          sourceKey: url.slice(url.indexOf('tmp/')),
        }
      },
    )

    await expect(
      promoteSharedExpenseUpdateDocuments([
        { id: 'created', url: 'https://cdn.example/tmp/created.jpg' },
        { id: 'converged', url: 'https://cdn.example/tmp/converged.jpg' },
        { id: 'fail', url: 'https://cdn.example/tmp/fail.jpg' },
      ]),
    ).rejects.toThrow('copy failed')

    expect(uploadMocks.deleteS3Object).toHaveBeenCalledTimes(1)
    expect(uploadMocks.deleteS3Object).toHaveBeenCalledWith(
      'https://cdn.example/documents/created.jpg',
    )
    expect(uploadMocks.deleteS3Object).not.toHaveBeenCalledWith(
      'https://cdn.example/tmp/created.jpg',
    )
    expect(uploadMocks.deleteS3Object).not.toHaveBeenCalledWith(
      'https://cdn.example/documents/converged.jpg',
    )
    expect(uploadMocks.deleteS3Object).not.toHaveBeenCalledWith(
      'https://cdn.example/tmp/converged.jpg',
    )
  })
})
