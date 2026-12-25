import { describe, expect, it, vi } from 'vitest'

import { render } from '@/test/test-utils'

const react = vi.hoisted(() => vi.fn())
const toast = vi.hoisted(() => vi.fn())
const captured = vi.hoisted(() => ({
  archive: undefined as
    | {
        onSuccess?: (...args: never[]) => unknown
        onError?: (error: { data?: { code?: string }; message: string }) => void
      }
    | undefined,
  remove: undefined as
    | {
        onSuccess?: (...args: never[]) => unknown
        onError?: (error: { message: string }) => void
      }
    | undefined,
}))

vi.mock('@/components/mascot/mascot-context', () => ({
  useMascotController: () => ({ react }),
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast }),
}))

vi.mock('@/lib/invalidate-account-groups', () => ({
  invalidateAccountGroupLists: vi.fn(async () => undefined),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      groups: {
        get: { invalidate: vi.fn(async () => undefined) },
        getDetails: { invalidate: vi.fn(async () => undefined) },
        invalidate: vi.fn(async () => undefined),
      },
    }),
    groups: {
      archive: {
        useMutation: (options: (typeof captured)['archive']) => {
          captured.archive = options
          return { mutateAsync: vi.fn() }
        },
      },
      delete: {
        useMutation: (options: (typeof captured)['remove']) => {
          captured.remove = options
          return { mutateAsync: vi.fn() }
        },
      },
      update: {
        useMutation: () => ({ mutateAsync: vi.fn() }),
      },
    },
  },
}))

import {
  useArchiveGroupMutation,
  useDeleteGroupMutation,
} from './edit-group-mutations'

function HookProbe({ archiveOnDelete = false }: { archiveOnDelete?: boolean }) {
  useArchiveGroupMutation({ onUnsettledBalances: () => undefined })
  useDeleteGroupMutation({ archiveOnDelete })
  return null
}

describe('group mutation mascot reactions', () => {
  it('acknowledges archive and delete, and stays quiet on unarchive', async () => {
    render(<HookProbe />)

    await captured.archive?.onSuccess?.(
      undefined as never,
      {
        groupId: 'group-1',
        archived: true,
      } as never,
    )
    expect(react).toHaveBeenCalledWith('acknowledge')

    react.mockClear()
    await captured.archive?.onSuccess?.(
      undefined as never,
      {
        groupId: 'group-1',
        archived: false,
      } as never,
    )
    expect(react).not.toHaveBeenCalled()

    react.mockClear()
    await captured.remove?.onSuccess?.(
      undefined as never,
      {
        groupId: 'group-1',
      } as never,
    )
    expect(react).toHaveBeenCalledWith('acknowledge')
    expect(toast).toHaveBeenLastCalledWith({
      description: 'Deletion scheduled in seven days.',
    })
  })

  it('uses the archival description instead of a permanent deletion toast when scheduling archival', async () => {
    toast.mockClear()
    render(<HookProbe archiveOnDelete />)

    await captured.remove?.onSuccess?.(
      undefined as never,
      {
        groupId: 'group-1',
      } as never,
    )

    expect(toast).toHaveBeenCalledWith({
      description:
        'This friend ledger has settled shared-expense history. It becomes read-only for seven days and is then archived instead of permanently deleted, preserving its history and settlements. Either of you can cancel during that time.',
    })
    expect(toast).not.toHaveBeenCalledWith({
      description: 'Deletion scheduled in seven days.',
    })
  })
})
