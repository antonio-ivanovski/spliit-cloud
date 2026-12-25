import { z } from 'zod'

import { prisma } from '@spliit/db'

import { buildBalancePayload } from '../../../../lib/api/balance-payload'
import { getGroupBalanceExpenses } from '../../../../lib/api/expenses/queries'
import { toBalanceExpense } from '../../../../lib/api/selects/balance-expense'
import { getFriendLedgerSharedBalanceExpenses } from '../../../../lib/api/shared-expenses/balances'
import { redactViewerDisplayName } from '../../../../lib/group-view'
import { resolveParticipantDisplayName } from '../../../../lib/invitations/display'
import {
  groupAccessFields,
  scopedGroupReadProcedure,
  groupViewerArgs,
  loadGroupViewer,
} from '../../../init'
import { listBalancesOutputSchema } from '../../../outputs/balances'

export const listGroupBalancesProcedure = scopedGroupReadProcedure(
  'spliit:groups:read',
)
  .input(
    z.object({
      groupId: z.string().min(1),
      ...groupAccessFields,
    }),
  )
  .output(listBalancesOutputSchema)
  .query(async ({ input, ctx }) => {
    const { group, ledger, viewer } = await loadGroupViewer(
      groupViewerArgs(input, ctx),
    )
    const [rows, sharedExpenses] = await Promise.all([
      getGroupBalanceExpenses(group.id, ledger.id),
      getFriendLedgerSharedBalanceExpenses(group.id, ledger.id),
    ])
    const expenses = [...rows.map(toBalanceExpense), ...sharedExpenses]

    return buildBalancePayload({
      client: prisma,
      group,
      ledger,
      expenses,
      resolveParticipantName: (participant) =>
        viewer.kind === 'ACTIVE'
          ? resolveParticipantDisplayName(participant)
          : redactViewerDisplayName(resolveParticipantDisplayName(participant)),
    })
  })
