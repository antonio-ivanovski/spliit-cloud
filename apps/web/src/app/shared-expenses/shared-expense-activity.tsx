import { useTranslation } from 'react-i18next'

import {
  ActivityItem,
  type Activity,
} from '@/app/groups/[groupId]/activity/activity-item'
import type { Currency } from '@/lib/currency'

/**
 * Participant-scoped activity timeline for a canonical shared expense. Rows
 * reuse the group activity renderer but never link to a group route (shared
 * expenses are group-less).
 */
export function SharedExpenseActivityList({
  sharedExpenseId,
  activities,
  currency,
  viewerParticipantId,
}: {
  sharedExpenseId: string
  activities: Activity[]
  currency: Currency | null
  viewerParticipantId?: string | null
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Activity' })
  if (activities.length === 0) return null
  return (
    <section
      className="space-y-2 border-t pt-4"
      aria-labelledby="shared-expense-activity-title"
      data-testid="shared-expense-activity"
    >
      <h2
        id="shared-expense-activity-title"
        className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
      >
        {t('title')}
      </h2>
      <div className="divide-y overflow-hidden rounded-md border">
        {activities.map((activity) => (
          <ActivityItem
            key={activity.id}
            groupId=""
            activity={activity}
            dateStyle="medium"
            viewerParticipantId={viewerParticipantId}
            currency={currency}
            sharedExpenseId={sharedExpenseId}
          />
        ))}
      </div>
    </section>
  )
}
