import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../test/mocks'
import { usePrismaMemoryStore } from '../../../test/prisma-memory-store'
import { authState, prismaMock } from '../../../test/state'
import { createTRPCContext } from '../../init'
import { groupsRouter } from './index'

const { planGroupDeletionNotificationsMock } = vi.hoisted(() => ({
  planGroupDeletionNotificationsMock: vi.fn(async () => [] as string[]),
}))

vi.mock('../../../lib/notifications/group-deletion', () => ({
  planGroupDeletionNotifications: planGroupDeletionNotificationsMock,
}))

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

beforeEach(() => {
  planGroupDeletionNotificationsMock.mockClear()
})

function makeCaller(authUserId: string) {
  return groupsRouter.createCaller({
    auth: {
      session: { id: 'sess-1' },
      user: {
        id: authUserId,
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice',
      },
    },
  } as never)
}

function seedGroup(args: {
  groupId: string
  callerRole?: 'ADMIN' | 'MEMBER' | null
  archived?: boolean
  groupType?: 'GROUP' | 'FRIEND'
  scheduledDeletionAt?: Date | null
  deletionRequestedAt?: Date | null
  deletionRequestedById?: string | null
}) {
  const groupId = args.groupId
  usePrismaMemoryStore({
    ledger: [{ id: 'ledger-1', currency: '$', currencyCode: 'USD' }],
    group: [
      {
        id: groupId,
        name: 'Test',
        ledgerId: 'ledger-1',
        archived: args.archived ?? false,
        groupType: args.groupType ?? 'GROUP',
        scheduledDeletionAt: args.scheduledDeletionAt ?? null,
        deletionRequestedAt: args.deletionRequestedAt ?? null,
        deletionRequestedById: args.deletionRequestedById ?? null,
      },
    ],
    groupMember:
      args.callerRole === null
        ? []
        : [
            {
              id: 'gm-self',
              groupId,
              accountId: 'acct-self',
              role: args.callerRole ?? 'ADMIN',
              status: 'ACTIVE',
            },
          ],
  })
}

describe('groupsRouter.delete', () => {
  it.each(['GROUP', 'FRIEND'] as const)(
    'schedules deletion seven days out for an admin of a %s group',
    async (groupType) => {
      const groupId = `grp-schedule-${groupType.toLowerCase()}`
      seedGroup({ groupId, groupType })
      const before = Date.now()

      const result = await makeCaller('acct-self').delete({ groupId })

      const after = Date.now()
      expect(result.scheduledDeletionAt).toBeInstanceOf(Date)
      expect(result.scheduledDeletionAt.getTime()).toBeGreaterThanOrEqual(
        before + SEVEN_DAYS_MS,
      )
      expect(result.scheduledDeletionAt.getTime()).toBeLessThanOrEqual(
        after + SEVEN_DAYS_MS,
      )

      const group = await prismaMock.group.findUnique({
        where: { id: groupId },
      })
      expect(group).toMatchObject({
        id: groupId,
        deletionRequestedById: 'acct-self',
        scheduledDeletionAt: result.scheduledDeletionAt,
      })
      expect(group?.deletionRequestedAt).toBeInstanceOf(Date)
      expect(planGroupDeletionNotificationsMock).toHaveBeenCalledTimes(1)
      expect(planGroupDeletionNotificationsMock).toHaveBeenCalledWith(
        expect.anything(),
        {
          groupId,
          actorAccountId: 'acct-self',
          event: 'scheduled',
          scheduledDeletionAt: result.scheduledDeletionAt,
        },
      )
    },
  )

  it('is idempotent while deletion is already scheduled and does not re-notify', async () => {
    const groupId = 'grp-idempotent'
    const deadline = new Date(Date.now() + 60 * 60 * 1000)
    seedGroup({
      groupId,
      scheduledDeletionAt: deadline,
      deletionRequestedAt: new Date(),
      deletionRequestedById: 'acct-self',
    })
    const caller = makeCaller('acct-self')

    for (let i = 0; i < 4; i++) {
      await expect(caller.delete({ groupId })).resolves.toEqual({
        scheduledDeletionAt: deadline,
      })
    }
    expect(planGroupDeletionNotificationsMock).not.toHaveBeenCalled()
  })

  it('rejects a MEMBER caller with FORBIDDEN', async () => {
    const groupId = 'grp-member'
    seedGroup({ groupId, callerRole: 'MEMBER' })

    await expect(
      makeCaller('acct-self').delete({ groupId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(planGroupDeletionNotificationsMock).not.toHaveBeenCalled()
    expect(
      await prismaMock.group.findUnique({ where: { id: groupId } }),
    ).toMatchObject({ scheduledDeletionAt: null })
  })

  it('rejects an archived group with FORBIDDEN', async () => {
    const groupId = 'grp-archived'
    seedGroup({ groupId, archived: true })

    await expect(
      makeCaller('acct-self').delete({ groupId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(
      await prismaMock.group.findUnique({ where: { id: groupId } }),
    ).toMatchObject({ scheduledDeletionAt: null })
  })

  it('rejects an unauthenticated caller with UNAUTHORIZED', async () => {
    authState.session = null
    const ctx = await createTRPCContext({
      req: new Request('http://localhost/api/test'),
    })

    await expect(
      groupsRouter
        .createCaller({ auth: ctx.auth } as never)
        .delete({ groupId: 'grp-unauth' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('rejects a non-member caller with FORBIDDEN', async () => {
    const groupId = 'grp-outsider'
    seedGroup({ groupId, callerRole: null })

    await expect(
      makeCaller('acct-self').delete({ groupId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('groupsRouter.cancelDeletion', () => {
  it('clears a pending schedule and can be repeated without duplicate notices', async () => {
    const groupId = 'grp-cancel'
    const deadline = new Date(Date.now() + 60 * 60 * 1000)
    seedGroup({
      groupId,
      scheduledDeletionAt: deadline,
      deletionRequestedAt: new Date(),
      deletionRequestedById: 'acct-self',
    })
    const caller = makeCaller('acct-self')

    await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
      cancelled: true,
    })
    expect(
      await prismaMock.group.findUnique({ where: { id: groupId } }),
    ).toMatchObject({
      scheduledDeletionAt: null,
      deletionRequestedAt: null,
      deletionRequestedById: null,
    })
    expect(planGroupDeletionNotificationsMock).toHaveBeenCalledTimes(1)
    expect(planGroupDeletionNotificationsMock).toHaveBeenCalledWith(
      expect.anything(),
      {
        groupId,
        actorAccountId: 'acct-self',
        event: 'cancelled',
        scheduledDeletionAt: deadline,
      },
    )

    await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
      cancelled: true,
    })
    expect(planGroupDeletionNotificationsMock).toHaveBeenCalledTimes(1)
  })

  it('rejects cancellation after the deadline without clearing the schedule', async () => {
    const groupId = 'grp-late-cancel'
    const deadline = new Date(Date.now() - 60 * 60 * 1000)
    seedGroup({
      groupId,
      scheduledDeletionAt: deadline,
      deletionRequestedAt: new Date(deadline.getTime() - 1000),
      deletionRequestedById: 'acct-self',
    })

    await expect(
      makeCaller('acct-self').cancelDeletion({ groupId }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    expect(
      await prismaMock.group.findUnique({ where: { id: groupId } }),
    ).toMatchObject({ scheduledDeletionAt: deadline })
    expect(planGroupDeletionNotificationsMock).not.toHaveBeenCalled()
  })

  it('rejects cancellation by a MEMBER with FORBIDDEN', async () => {
    const groupId = 'grp-cancel-member'
    seedGroup({
      groupId,
      callerRole: 'MEMBER',
      scheduledDeletionAt: new Date(Date.now() + 60 * 60 * 1000),
      deletionRequestedById: 'acct-self',
    })

    await expect(
      makeCaller('acct-self').cancelDeletion({ groupId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(planGroupDeletionNotificationsMock).not.toHaveBeenCalled()
  })
})

describe('groupsRouter.delete rate limit', () => {
  it('limits new schedules to three per group per actor per hour but never cancels or reads', async () => {
    const groupId = 'grp-rate-limit'
    seedGroup({ groupId })
    const caller = makeCaller('acct-self')

    for (let i = 0; i < 3; i++) {
      const scheduled = await caller.delete({ groupId })
      // Repeated reads of the existing schedule are exempt.
      await expect(caller.delete({ groupId })).resolves.toEqual(scheduled)
      await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
        cancelled: true,
      })
    }

    await expect(caller.delete({ groupId })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    })
    // Cancellation remains available even after the schedule limit is spent.
    await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
      cancelled: true,
    })
    expect(planGroupDeletionNotificationsMock).toHaveBeenCalledTimes(6)
  })

  it('refunds quota for a rolled-back attempt while still limiting three successes', async () => {
    const groupId = 'grp-rate-limit-rollback'
    seedGroup({ groupId })
    const caller = makeCaller('acct-self')
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)

    try {
      planGroupDeletionNotificationsMock.mockRejectedValueOnce(
        new Error('notification planning failed'),
      )
      await expect(caller.delete({ groupId })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      })

      // The in-memory Prisma mock cannot roll back writes; reset the row to
      // the committed state a rolled-back transaction would leave behind.
      await prismaMock.group.update({
        where: { id: groupId },
        data: {
          scheduledDeletionAt: null,
          deletionRequestedAt: null,
          deletionRequestedById: null,
        },
      })

      for (let i = 0; i < 3; i++) {
        await expect(caller.delete({ groupId })).resolves.toMatchObject({
          scheduledDeletionAt: expect.any(Date),
        })
        await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
          cancelled: true,
        })
      }

      await expect(caller.delete({ groupId })).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
      })
      expect(
        await prismaMock.group.findUnique({ where: { id: groupId } }),
      ).toMatchObject({
        scheduledDeletionAt: null,
        deletionRequestedAt: null,
        deletionRequestedById: null,
      })
    } finally {
      consoleError.mockRestore()
    }
  })
})
