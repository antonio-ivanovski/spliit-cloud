import { describe, expect, it, vi } from 'vitest'

import { env } from '../lib/env'
import '../test/mocks'
import { sealStagedDocumentClaims } from '../lib/import-documents'
import { authState, prismaMock } from '../test/state'
import {
  createProfileImageUploadUrl,
  createUploadUrl,
  deleteS3Object,
  isProfileImageUrlForAccount,
  promoteUploadedDocument,
  verifyAndPromoteImportDocument,
  validateProfileImageUpload,
} from './upload'

function makeRequest(): Request {
  return new Request('http://localhost/uploads/presign', {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
  })
}

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(
    async () => 'https://s3.example.com/presigned-upload-url',
  ),
}))

const mockS3Client = vi.hoisted(() => ({
  send: vi.fn().mockResolvedValue({}),
}))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(function () {
    return mockS3Client
  }),
  PutObjectCommand: vi.fn(function (input: unknown) {
    return input
  }),
  CopyObjectCommand: vi.fn(function (input: unknown) {
    return input
  }),
  DeleteObjectCommand: vi.fn(function (input: unknown) {
    return input
  }),
  HeadObjectCommand: vi.fn(function (input: unknown) {
    return input
  }),
}))

describe('createUploadUrl', () => {
  it('returns 401 when the caller is not authenticated (and skips env lookup)', async () => {
    authState.session = null

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(401)
    const body = await response.json()
    expect(body.error).toBe('Unauthenticated')
    expect(prismaMock.ledger.findUnique).not.toHaveBeenCalled()
  })

  it('returns 400 when ledgerId is missing', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })

    const response = await createUploadUrl(
      makeRequest(),
      undefined,
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Missing ledgerId')
    expect(prismaMock.ledger.findUnique).not.toHaveBeenCalled()
  })

  it("returns 403 when the caller is not an active member of the ledger's group", async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue({
      id: 'ledger-1',
      group: {
        members: [], // no active membership for this account
      },
    } as never)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.error).toBe('Not authorized to upload to this ledger')
  })

  it('returns 400 when the file size exceeds the limit', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
      3 * 1024 ** 2, // 3 MB > 2 MB limit
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('File exceeds the maximum upload size')
  })

  it.each([
    ['receipt.exe', 'application/octet-stream'],
    ['receipt.svg', 'image/svg+xml'],
    ['receipt.pdf', 'application/x-msdownload'],
  ])(
    'rejects unsupported attachment types before presigning (%s)',
    async (fileName, contentType) => {
      authState.session = {
        user: { id: 'acct-1' },
        session: { id: 'sess-1' },
      }
      prismaMock.user.findUnique.mockResolvedValue({
        id: 'acct-1',
        email: 'alice@example.com',
      })

      const response = await createUploadUrl(
        makeRequest(),
        'ledger-1',
        fileName,
        contentType,
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toMatchObject({
        error: 'Unsupported expense document type',
      })
      expect(prismaMock.ledger.findUnique).not.toHaveBeenCalled()
    },
  )

  it('allows a supported attachment at exactly the 2 MB boundary', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue({
      id: 'ledger-1',
      group: {
        members: [{ accountId: 'acct-1', status: 'ACTIVE' }],
      },
    } as never)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
      2 * 1024 ** 2,
    )

    expect(response.status).toBe(200)
  })

  it('honors MAX_EXPENSE_DOCUMENT_SIZE_MB when raised', async () => {
    const original = env.MAX_EXPENSE_DOCUMENT_SIZE_MB
    env.MAX_EXPENSE_DOCUMENT_SIZE_MB = 10
    try {
      authState.session = {
        user: { id: 'acct-1' },
        session: { id: 'sess-1' },
      }
      prismaMock.user.findUnique.mockResolvedValue({
        id: 'acct-1',
        email: 'alice@example.com',
      })
      prismaMock.ledger.findUnique.mockResolvedValue({
        id: 'ledger-1',
        group: {
          members: [{ accountId: 'acct-1', status: 'ACTIVE' }],
        },
      } as never)

      const allowed = await createUploadUrl(
        makeRequest(),
        'ledger-1',
        'receipt.pdf',
        'application/pdf',
        5 * 1024 ** 2,
      )
      expect(allowed.status).toBe(200)

      const rejected = await createUploadUrl(
        makeRequest(),
        'ledger-1',
        'receipt.pdf',
        'application/pdf',
        10 * 1024 ** 2 + 1,
      )
      expect(rejected.status).toBe(400)
      await expect(rejected.json()).resolves.toMatchObject({
        error: 'File exceeds the maximum upload size',
      })
    } finally {
      env.MAX_EXPENSE_DOCUMENT_SIZE_MB = original
    }
  })

  it('returns 404 when the ledger does not exist', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue(null)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(404)
  })

  it('returns a presigned URL when the caller is an active member', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue({
      id: 'ledger-1',
      group: {
        members: [
          {
            accountId: 'acct-1',
            status: 'ACTIVE',
          },
        ],
      },
    } as never)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.uploadUrl).toBe('https://s3.example.com/presigned-upload-url')
    expect(typeof body.fileUrl).toBe('string')
    expect(body.fileUrl).toContain('spliit-test-bucket')
    expect(body.fileUrl).toMatch(/\/tmp\/document-.*\.pdf$/)
    expect(body.key).toMatch(/^tmp\/document-/)
  })

  it('rejects uploads when group deletion is pending', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue({
      id: 'ledger-1',
      group: {
        scheduledDeletionAt: new Date('2026-08-01T00:00:00.000Z'),
        members: [{ accountId: 'acct-1', status: 'ACTIVE' }],
      },
    } as never)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.error).toMatch(/pending deletion/i)
  })

  it('uses S3_UPLOAD_PUBLIC_URL for browser-readable file URLs when configured', async () => {
    env.S3_UPLOAD_PUBLIC_URL = 'https://uploads.spliit.cloud/'
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue({
      id: 'ledger-1',
      group: {
        members: [
          {
            accountId: 'acct-1',
            status: 'ACTIVE',
          },
        ],
      },
    } as never)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.fileUrl).toMatch(
      /^https:\/\/uploads\.spliit\.cloud\/tmp\/document-/,
    )
    expect(body.fileUrl).toMatch(/\.pdf$/)
    env.S3_UPLOAD_PUBLIC_URL = undefined
  })

  it('builds a path-style file URL when S3_UPLOAD_PUBLIC_URL embeds the bucket', async () => {
    // Simulates a local MinIO/MaxIO setup where the public URL points at the
    // object-store endpoint with the bucket as a path segment.
    env.S3_UPLOAD_PUBLIC_URL = 'http://localhost:9000/spliit-test-bucket'
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })
    prismaMock.ledger.findUnique.mockResolvedValue({
      id: 'ledger-1',
      group: {
        members: [
          {
            accountId: 'acct-1',
            status: 'ACTIVE',
          },
        ],
      },
    } as never)

    const response = await createUploadUrl(
      makeRequest(),
      'ledger-1',
      'receipt.pdf',
      'application/pdf',
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.fileUrl).toMatch(
      /^http:\/\/localhost:9000\/spliit-test-bucket\/tmp\/document-/,
    )
    expect(body.fileUrl).toMatch(/\.pdf$/)
    expect(body.key).toMatch(/^tmp\/document-/)
    env.S3_UPLOAD_PUBLIC_URL = undefined
  })
})

describe('profile image uploads', () => {
  it('requires an authenticated account', async () => {
    authState.session = null

    const response = await createProfileImageUploadUrl(makeRequest(), 100)

    expect(response.status).toBe(401)
  })

  it('issues an owned, versioned direct upload URL', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })

    const response = await createProfileImageUploadUrl(makeRequest(), 100)

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.uploadUrl).toBe('https://s3.example.com/presigned-upload-url')
    expect(body.fileUrl).toMatch(/profile-images\/acct-1\/.+\.jpg$/)
    expect(isProfileImageUrlForAccount(body.fileUrl, 'acct-1')).toBe(true)
    expect(isProfileImageUrlForAccount(body.fileUrl, 'acct-2')).toBe(false)
  })

  it('rejects a declared file larger than 512 KB', async () => {
    authState.session = {
      user: { id: 'acct-1' },
      session: { id: 'sess-1' },
    }
    prismaMock.user.findUnique.mockResolvedValue({
      id: 'acct-1',
      email: 'alice@example.com',
    })

    const response = await createProfileImageUploadUrl(
      makeRequest(),
      513 * 1024,
    )

    expect(response.status).toBe(400)
  })

  it('validates the stored object metadata before accepting it', async () => {
    mockS3Client.send.mockResolvedValueOnce({
      ContentType: 'image/jpeg',
      ContentLength: 100,
    })
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/profile-images/acct-1/avatar.jpg'

    await expect(validateProfileImageUpload(url, 'acct-1')).resolves.toBe(true)

    mockS3Client.send.mockResolvedValueOnce({
      ContentType: 'image/jpeg',
      ContentLength: 513 * 1024,
    })
    await expect(validateProfileImageUpload(url, 'acct-1')).resolves.toBe(false)
  })
})

describe('promoteUploadedDocument', () => {
  beforeEach(() => {
    mockS3Client.send.mockReset()
    mockS3Client.send.mockImplementation(
      async (input: { Key?: string; CopySource?: string }) => {
        if (input.Key?.startsWith('documents/') && !input.CopySource)
          throw Object.assign(new Error('NotFound'), {
            $metadata: { httpStatusCode: 404 },
          })
        return {}
      },
    )
  })

  it('returns the original URL when uploads are not configured', async () => {
    const originalBucket = env.S3_UPLOAD_BUCKET
    env.S3_UPLOAD_BUCKET = ''
    try {
      const url = 'https://example.com/tmp/doc.jpg'
      const result = await promoteUploadedDocument(url)
      expect(result).toBe(url)
      expect(mockS3Client.send).not.toHaveBeenCalled()
    } finally {
      env.S3_UPLOAD_BUCKET = originalBucket
    }
  })

  it('returns the original URL when key is not under tmp/', async () => {
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/documents/doc.jpg'
    const result = await promoteUploadedDocument(url)
    expect(result).toBe(url)
    expect(mockS3Client.send).not.toHaveBeenCalled()
  })

  it('copies tmp/... key to documents/... and deletes the temp object', async () => {
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/document-test.jpg'

    await promoteUploadedDocument(url)

    expect(mockS3Client.send).toHaveBeenCalledTimes(3)
    const [, copyInput, deleteInput] = mockS3Client.send.mock.calls.map(
      (c) => c[0],
    )

    expect(copyInput).toMatchObject({
      Bucket: 'spliit-test-bucket',
      CopySource: expect.stringContaining('spliit-test-bucket/'),
      Key: 'documents/document-test.jpg',
    })
    expect(deleteInput).toMatchObject({
      Bucket: 'spliit-test-bucket',
      Key: 'tmp/document-test.jpg',
    })
  })

  it('can retain the temp object for a retry-safe import prepare', async () => {
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/imports/acct/session/document-test.jpg'

    await promoteUploadedDocument(url, { deleteSource: false })

    expect(mockS3Client.send).toHaveBeenCalledTimes(2)
    expect(
      mockS3Client.send.mock.calls.some(([input]) => {
        return (input as { Key?: string }).Key?.startsWith('tmp/')
      }),
    ).toBe(false)
  })

  it('returns permanent public URL after promotion', async () => {
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/document-test.jpg'

    const result = await promoteUploadedDocument(url)

    expect(result).toContain('documents/document-test.jpg')
    expect(result).not.toContain('tmp/')
  })

  it('replays promotion when the permanent object already exists', async () => {
    mockS3Client.send.mockReset()
    mockS3Client.send.mockResolvedValue({ ContentLength: 123 })
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/document-test.jpg'

    const result = await promoteUploadedDocument(url)

    expect(result).toContain('documents/document-test.jpg')
    expect(mockS3Client.send).toHaveBeenCalledTimes(1)
  })

  it('does not promote when the permanent-object check fails', async () => {
    const failure = Object.assign(new Error('AccessDenied'), {
      $metadata: { httpStatusCode: 403 },
    })
    mockS3Client.send.mockRejectedValueOnce(failure)
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/document-test.jpg'

    await expect(promoteUploadedDocument(url)).rejects.toBe(failure)
    expect(mockS3Client.send).toHaveBeenCalledTimes(1)
  })

  it('converges when another attempt wins the promotion race', async () => {
    const missing = Object.assign(new Error('NotFound'), {
      $metadata: { httpStatusCode: 404 },
    })
    mockS3Client.send
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(new Error('Temporary source no longer exists'))
      .mockResolvedValueOnce({ ContentLength: 123 })
    const url =
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/document-test.jpg'

    await expect(promoteUploadedDocument(url)).resolves.toContain(
      'documents/document-test.jpg',
    )
    expect(mockS3Client.send).toHaveBeenCalledTimes(3)
  })

  it('uses S3_UPLOAD_PUBLIC_URL for the permanent URL when configured', async () => {
    env.S3_UPLOAD_PUBLIC_URL = 'https://uploads.spliit.cloud/'
    try {
      const url = 'https://uploads.spliit.cloud/tmp/document-test.jpg'

      const result = await promoteUploadedDocument(url)

      expect(result).toBe(
        'https://uploads.spliit.cloud/documents/document-test.jpg',
      )
    } finally {
      env.S3_UPLOAD_PUBLIC_URL = undefined
    }
  })

  it('promotes a path-style URL (MinIO/MaxIO) by stripping the bucket prefix', async () => {
    // Mirrors the local dev setup where S3_UPLOAD_PUBLIC_URL embeds the
    // bucket name as a path segment (e.g. http://localhost:9000/<bucket>).
    env.S3_UPLOAD_PUBLIC_URL = 'http://localhost:9000/spliit-test-bucket'
    try {
      const url =
        'http://localhost:9000/spliit-test-bucket/tmp/document-test.jpg'

      const result = await promoteUploadedDocument(url)

      expect(mockS3Client.send).toHaveBeenCalledTimes(3)
      const [, copyInput, deleteInput] = mockS3Client.send.mock.calls.map(
        (c) => c[0],
      )

      expect(copyInput).toMatchObject({
        Bucket: 'spliit-test-bucket',
        CopySource: 'spliit-test-bucket/tmp%2Fdocument-test.jpg',
        Key: 'documents/document-test.jpg',
      })
      expect(deleteInput).toMatchObject({
        Bucket: 'spliit-test-bucket',
        Key: 'tmp/document-test.jpg',
      })
      expect(result).toBe(
        'http://localhost:9000/spliit-test-bucket/documents/document-test.jpg',
      )
    } finally {
      env.S3_UPLOAD_PUBLIC_URL = undefined
    }
  })

  it('treats a path-style URL not under tmp/ as already permanent', async () => {
    env.S3_UPLOAD_PUBLIC_URL = 'http://localhost:9000/spliit-test-bucket'
    try {
      const url =
        'http://localhost:9000/spliit-test-bucket/documents/document-test.jpg'

      const result = await promoteUploadedDocument(url)

      expect(result).toBe(url)
      expect(mockS3Client.send).not.toHaveBeenCalled()
    } finally {
      env.S3_UPLOAD_PUBLIC_URL = undefined
    }
  })
})

describe('verifyAndPromoteImportDocument', () => {
  it('can verify and replay the same staged token while tmp is retained', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001'
    const key = `tmp/imports/acct-1/${sessionId}/document-test.jpg`
    const fileUrl = `https://spliit-test-bucket.s3.us-east-1.amazonaws.com/${key}`
    const token = await sealStagedDocumentClaims({
      aud: 'spliit:import-staged-document',
      accountId: 'acct-1',
      sessionId,
      expenseIndex: 0,
      sourceDocumentId: 'source-doc-1',
      key,
      fileUrl,
      fileSize: 100,
      width: 640,
      height: 480,
    })
    let permanentExists = false
    mockS3Client.send.mockReset()
    mockS3Client.send.mockImplementation(
      async (input: { Key?: string; CopySource?: string }) => {
        if (input.Key === key) {
          return { ContentType: 'image/jpeg', ContentLength: 100 }
        }
        if (input.Key?.startsWith('documents/') && !input.CopySource) {
          if (permanentExists) return { ContentLength: 100 }
          throw Object.assign(new Error('NotFound'), {
            $metadata: { httpStatusCode: 404 },
          })
        }
        if (input.CopySource) permanentExists = true
        return {}
      },
    )

    const first = await verifyAndPromoteImportDocument({
      token,
      accountId: 'acct-1',
      sessionId,
    })
    const retry = await verifyAndPromoteImportDocument({
      token,
      accountId: 'acct-1',
      sessionId,
    })

    expect(first.url).toContain('documents/imports/acct-1/')
    expect(retry).toEqual(first)
    expect(mockS3Client.send).toHaveBeenCalledTimes(5)
    expect(
      mockS3Client.send.mock.calls.filter(
        ([input]) => !!(input as { CopySource?: string }).CopySource,
      ),
    ).toHaveLength(1)
  })

  it('replays a staged token after tmp cleanup when the permanent copy exists', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001'
    const key = `tmp/imports/acct-1/${sessionId}/document-test.jpg`
    const fileUrl = `https://spliit-test-bucket.s3.us-east-1.amazonaws.com/${key}`
    const token = await sealStagedDocumentClaims({
      aud: 'spliit:import-staged-document',
      accountId: 'acct-1',
      sessionId,
      expenseIndex: 0,
      sourceDocumentId: 'source-doc-1',
      key,
      fileUrl,
      fileSize: 100,
      width: 640,
      height: 480,
    })
    mockS3Client.send.mockReset()
    mockS3Client.send.mockImplementation(
      async (input: { Key?: string; CopySource?: string }) => {
        if (input.Key === key) {
          throw Object.assign(new Error('NotFound'), {
            $metadata: { httpStatusCode: 404 },
          })
        }
        if (input.Key?.startsWith('documents/') && !input.CopySource) {
          return { ContentType: 'image/jpeg', ContentLength: 100 }
        }
        throw new Error('Unexpected S3 request')
      },
    )

    const replay = await verifyAndPromoteImportDocument({
      token,
      accountId: 'acct-1',
      sessionId,
    })

    expect(replay.url).toContain('documents/imports/acct-1/')
    expect(mockS3Client.send).toHaveBeenCalledTimes(2)
    expect(
      mockS3Client.send.mock.calls.some(
        ([input]) => !!(input as { CopySource?: string }).CopySource,
      ),
    ).toBe(false)
  })
})

describe('deleteS3Object', () => {
  beforeEach(() => {
    mockS3Client.send.mockReset()
    mockS3Client.send.mockResolvedValue({})
  })

  it('is a no-op when uploads are not configured', async () => {
    const originalBucket = env.S3_UPLOAD_BUCKET
    env.S3_UPLOAD_BUCKET = ''
    try {
      await deleteS3Object('https://example.com/tmp/doc.jpg')
      expect(mockS3Client.send).not.toHaveBeenCalled()
    } finally {
      env.S3_UPLOAD_BUCKET = originalBucket
    }
  })

  it('strips the bucket prefix from a path-style URL before sending the delete', async () => {
    env.S3_UPLOAD_PUBLIC_URL = 'http://localhost:9000/spliit-test-bucket'
    try {
      await deleteS3Object(
        'http://localhost:9000/spliit-test-bucket/tmp/document-test.jpg',
      )

      expect(mockS3Client.send).toHaveBeenCalledTimes(1)
      expect(mockS3Client.send.mock.calls[0][0]).toMatchObject({
        Bucket: 'spliit-test-bucket',
        Key: 'tmp/document-test.jpg',
      })
    } finally {
      env.S3_UPLOAD_PUBLIC_URL = undefined
    }
  })

  it('uses the URL path directly for a virtual-hosted-style URL', async () => {
    await deleteS3Object(
      'https://spliit-test-bucket.s3.us-east-1.amazonaws.com/tmp/document-test.jpg',
    )

    expect(mockS3Client.send).toHaveBeenCalledTimes(1)
    expect(mockS3Client.send.mock.calls[0][0]).toMatchObject({
      Bucket: 'spliit-test-bucket',
      Key: 'tmp/document-test.jpg',
    })
  })
})
