import { useId } from 'react'

import { cn } from '@/lib/utils'

import { useSharedExpenseFxMessages } from './fx-messages'
import { FxDestinationLane } from './fx-ui'
import {
  buildDestinationGroups,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxLeg,
  type SharedExpenseFxParticipant,
  type SharedExpenseFxSnapshot,
} from './types'

/**
 * Read-only stored snapshot summary for shared-expense detail. Uses only
 * already-frozen snapshots (and optional stored converted legs); it never
 * queries live FX and therefore stays available offline.
 */
export function SharedExpenseFxStoredPreview({
  snapshots,
  legs,
  originalCurrency,
  participants,
  currentParticipantId,
  className,
}: {
  snapshots: readonly SharedExpenseFxSnapshot[]
  /** Optional stored converted legs, when the caller already has them. */
  legs?: readonly SharedExpenseFxLeg[]
  originalCurrency: SharedExpenseFxCurrency
  participants: readonly SharedExpenseFxParticipant[]
  currentParticipantId?: string | null
  className?: string
}) {
  const t = useSharedExpenseFxMessages()
  const headingId = useId()
  if (snapshots.length === 0 && (!legs || legs.length === 0)) return null

  const groups = buildDestinationGroups({
    legs,
    snapshots,
    includeUnreferencedSnapshots: true,
  })

  return (
    <section
      className={cn('space-y-3 rounded-lg border bg-card px-4 py-4', className)}
      aria-labelledby={headingId}
      data-testid="shared-expense-fx-stored-preview"
    >
      <div className="space-y-1">
        <h3
          id={headingId}
          className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
        >
          {t('fx.saved.title')}
        </h3>
        <p className="text-xs text-muted-foreground">
          {t('fx.saved.description')}
        </p>
      </div>
      <div className="space-y-2">
        {groups.map((group) => (
          <FxDestinationLane
            key={group.key}
            group={group}
            originalCurrency={originalCurrency}
            participants={participants}
            currentParticipantId={currentParticipantId}
            mode="stored"
          />
        ))}
      </div>
    </section>
  )
}
