import { Info } from 'lucide-react'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useLocale } from '@/i18n/react'
import type { Balances, SuggestedSettlement } from '@/lib/balances'
import { getPublicBalances } from '@/lib/balances'
import type { Currency } from '@/lib/currency'
import { cn, formatCurrency } from '@/lib/utils'
import type {
  IndividualSettlementPolicy,
  SubgroupDefinition,
  SubgroupSettlementPlan,
} from '@spliit/domain/subgroup-settlements'

import type { BalanceView } from './balance-view-selector'
import { SettlementSection } from './balances-card'
import { BalancesLoading, SettlementsLoading } from './balances-loading'
import type { CurrencyBalance } from './currency-balances'
import { CurrencySection } from './currency-section'
import { SettlementCardHeader } from './settlement-card-header'
import type { SettlementMode } from './settlement-controls'
import {
  SettlementGroupActions,
  SettlementGroupButton,
} from './settlement-group-actions'
import {
  buildSettlementGroups,
  settlementLegKey,
  sumSettlementLegs,
  type SettlementDirection,
} from './settlement-groups'
import {
  SettlementBalanceList,
  SettlementGroupCard,
  SettlementLegRow,
  SettlementAvatar,
  type SettlementIdentity,
} from './settlement-ui'
import type { SettlementView } from './settlement-view-selector'
import { SubgroupSettlementCard } from './subgroup-settlement-card'
import { VisualSubgroupSettlement } from './visual-subgroup-settlement'

type Participant = {
  id: string
  name: string
  account?: { id: string; name?: string | null; image?: string | null } | null
  removed?: boolean
}

const EMPTY_SUBGROUPS: SubgroupDefinition[] = []

export function SimpleBalancesCard({
  isLoading,
  participantCount,
  currencyDisplay,
  balances,
  suggestedSettlements,
  directSettlements,
  settlementView = 'simplified',
  onSettlementViewChange,
  currencyBalances,
  participants,
  groupCurrency,
  groupId,
  settlementMode = 'individual',
  onSettlementModeChange,
  subgroups = EMPTY_SUBGROUPS,
  subgroupSettlementPlan,
  individualSettlementPolicy,
  view = 'simple',
}: {
  isLoading: boolean
  participantCount?: number
  currencyDisplay: 'group' | 'original'
  balances: Balances | undefined
  suggestedSettlements: SuggestedSettlement[] | undefined
  directSettlements?: SuggestedSettlement[]
  settlementView?: SettlementView
  onSettlementViewChange?: (view: SettlementView) => void
  currencyBalances: CurrencyBalance[]
  participants: Participant[]
  groupCurrency: Currency | undefined
  groupId: string
  individualSettlementPolicy?: IndividualSettlementPolicy
  settlementMode?: SettlementMode
  onSettlementModeChange?: (mode: SettlementMode) => void
  subgroups?: SubgroupDefinition[]
  subgroupSettlementPlan?: SubgroupSettlementPlan
  view?: BalanceView
}) {
  const isDirect = settlementView === 'direct'
  const directLegs = isDirect ? (directSettlements ?? []) : []
  const displayBalances = isDirect ? getPublicBalances(directLegs) : balances
  const displaySettlements = isDirect ? directLegs : suggestedSettlements
  const displayCurrencyBalances = isDirect
    ? currencyBalances.map((summary) => {
        const legs = summary.directSettlements ?? []
        return {
          ...summary,
          balances: getPublicBalances(legs),
          suggestedSettlements: legs,
        }
      })
    : currencyBalances
  const hasDisplayedActivity = isLoading
    ? true
    : currencyDisplay === 'original'
      ? displayCurrencyBalances.some((summary) =>
          hasOverviewContent(summary, participants),
        )
      : (hasActivity({
          balances: displayBalances ?? {},
          suggestedSettlements: displaySettlements ?? [],
        }) &&
          overviewHasContent(
            displayBalances ?? {},
            displaySettlements ?? [],
            participants,
          )) ||
        (!isDirect && Boolean(subgroupSettlementPlan?.hasInternalBalances))

  return (
    <div className="space-y-4">
      <SuggestedPaymentsCard
        isLoading={isLoading}
        participantCount={participantCount}
        currencyDisplay={currencyDisplay}
        balances={displayBalances}
        suggestedSettlements={displaySettlements}
        settlementView={settlementView}
        onSettlementViewChange={onSettlementViewChange}
        currencyBalances={displayCurrencyBalances}
        participants={participants}
        groupCurrency={groupCurrency}
        groupId={groupId}
        settlementMode={settlementMode}
        subgroups={subgroups}
        subgroupSettlementPlan={subgroupSettlementPlan}
        individualSettlementPolicy={individualSettlementPolicy}
        onSwitchToIndividual={() => onSettlementModeChange?.('individual')}
        onSettlementModeChange={onSettlementModeChange}
        view={view}
      />
      {hasDisplayedActivity ? (
        <BalanceOverviewCard
          isLoading={isLoading}
          participantCount={participantCount}
          currencyDisplay={currencyDisplay}
          balances={displayBalances}
          suggestedSettlements={displaySettlements}
          settlementView={settlementView}
          currencyBalances={displayCurrencyBalances}
          participants={participants}
          groupCurrency={groupCurrency}
          groupId={groupId}
          settlementMode={settlementMode}
          subgroups={subgroups}
          subgroupSettlementPlan={subgroupSettlementPlan}
          onSwitchToIndividual={() => onSettlementModeChange?.('individual')}
        />
      ) : null}
    </div>
  )
}

type BalanceCardProps = {
  isLoading: boolean
  participantCount?: number
  currencyDisplay: 'group' | 'original'
  balances: Balances | undefined
  suggestedSettlements: SuggestedSettlement[] | undefined
  settlementView: SettlementView
  onSettlementViewChange?: (view: SettlementView) => void
  currencyBalances: CurrencyBalance[]
  participants: Participant[]
  groupCurrency: Currency | undefined
  groupId: string
  settlementMode: SettlementMode
  subgroups: SubgroupDefinition[]
  subgroupSettlementPlan?: SubgroupSettlementPlan
  individualSettlementPolicy?: IndividualSettlementPolicy
  onSwitchToIndividual?: () => void
  onSettlementModeChange?: (mode: SettlementMode) => void
}

function SuggestedPaymentsCard({
  isLoading,
  participantCount,
  currencyDisplay,
  balances,
  suggestedSettlements,
  settlementView,
  onSettlementViewChange,
  currencyBalances,
  participants,
  groupCurrency,
  groupId,
  settlementMode,
  subgroups,
  subgroupSettlementPlan,
  individualSettlementPolicy,
  onSwitchToIndividual,
  onSettlementModeChange,
  view,
}: BalanceCardProps & {
  view: BalanceView
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })
  const [groupBy, setGroupBy] = useState<SettlementDirection>('pay')

  return (
    <Card>
      <SettlementCardHeader
        title={t('simple.suggestedPayments')}
        description={t('Settlements.description')}
        settlementMode={
          settlementView !== 'direct' &&
          currencyDisplay === 'group' &&
          onSettlementModeChange
            ? settlementMode
            : undefined
        }
        onSettlementModeChange={
          settlementView === 'direct' ? undefined : onSettlementModeChange
        }
        settlementView={settlementView}
        onSettlementViewChange={onSettlementViewChange}
      />
      <CardContent className="px-4 pb-4 sm:px-6 sm:pb-6">
        {isLoading ? (
          <SettlementsLoading participantCount={participantCount} />
        ) : currencyDisplay === 'original' ? (
          <OriginalCurrencyPayments
            view={view}
            settlementView={settlementView}
            currencyBalances={currencyBalances}
            participants={participants}
            groupId={groupId}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
          />
        ) : hasActivity({
            balances: balances ?? {},
            suggestedSettlements: suggestedSettlements ?? [],
          }) ||
          (settlementView !== 'direct' &&
            subgroupSettlementPlan?.hasInternalBalances) ? (
          <GroupCurrencyPayments
            view={view}
            settlementView={settlementView}
            balances={balances ?? {}}
            suggestedSettlements={suggestedSettlements ?? []}
            participants={participants}
            currency={groupCurrency}
            groupId={groupId}
            settlementMode={settlementMode}
            subgroups={subgroups}
            subgroupSettlementPlan={subgroupSettlementPlan}
            individualSettlementPolicy={individualSettlementPolicy}
            onSwitchToIndividual={onSwitchToIndividual}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
          />
        ) : (
          <SimpleEmptyState settlementView={settlementView} />
        )}
      </CardContent>
    </Card>
  )
}

function BalanceOverviewCard({
  isLoading,
  participantCount,
  currencyDisplay,
  balances,
  suggestedSettlements,
  settlementView,
  currencyBalances,
  participants,
  groupCurrency,
  groupId,
  settlementMode,
  subgroups,
  subgroupSettlementPlan,
  onSwitchToIndividual,
}: BalanceCardProps) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })
  const isSubgroupOverview =
    settlementView !== 'direct' &&
    currencyDisplay === 'group' &&
    settlementMode === 'subgroups' &&
    subgroups.length > 0

  return (
    <Card>
      <SettlementCardHeader
        title={isSubgroupOverview ? t('subgroups.balanceTitle') : t('title')}
        description={
          isSubgroupOverview
            ? t('subgroups.balanceDescription')
            : t('description')
        }
      />
      <CardContent className="px-4 pb-4 sm:px-6 sm:pb-6">
        {isLoading ? (
          <BalancesLoading participantCount={participantCount} />
        ) : currencyDisplay === 'original' ? (
          <OriginalCurrencyOverview
            settlementView={settlementView}
            currencyBalances={currencyBalances}
            participants={participants}
          />
        ) : settlementView !== 'direct' &&
          settlementMode === 'subgroups' &&
          groupCurrency &&
          subgroups.length > 0 ? (
          <SubgroupSettlementCard
            groupId={groupId}
            currency={groupCurrency}
            participants={participants}
            settlementPlan={subgroupSettlementPlan}
            onSwitchToIndividual={onSwitchToIndividual}
            showPayments={false}
          />
        ) : groupCurrency ? (
          <SimpleBalanceOverviewContent
            balances={balances ?? {}}
            suggestedSettlements={suggestedSettlements}
            participants={participants}
            currency={groupCurrency}
          />
        ) : (
          <SimpleEmptyState settlementView={settlementView} />
        )}
      </CardContent>
    </Card>
  )
}

function SettlementDirectionPicker({
  value,
  onChange,
  className,
}: {
  value: SettlementDirection
  onChange: (value: SettlementDirection) => void
  className?: string
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })

  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => {
        if (next === 'pay' || next === 'receive') onChange(next)
      }}
      aria-label={t('simple.suggestedPayments')}
      className={cn(
        'inline-flex w-full min-w-0 gap-0.5 rounded-lg border border-border bg-muted/40 p-0.5 sm:w-auto sm:min-w-44',
        className,
      )}
    >
      <SettlementDirectionOption
        value="pay"
        selected={value === 'pay'}
        title={t('direction.toPay')}
      />
      <SettlementDirectionOption
        value="receive"
        selected={value === 'receive'}
        title={t('direction.toReceive')}
      />
    </RadioGroup>
  )
}

function SettlementDirectionOption({
  value,
  selected,
  title,
}: {
  value: SettlementDirection
  selected: boolean
  title: string
}) {
  return (
    <label
      className={`group flex min-h-9 min-w-0 flex-1 cursor-pointer items-center justify-center rounded-md px-2 py-1 text-xs transition-colors ${selected ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
    >
      <span className="truncate font-medium">{title}</span>
      <RadioGroupItem value={value} className="sr-only" />
    </label>
  )
}

function GroupCurrencyPayments({
  view,
  settlementView,
  balances,
  suggestedSettlements,
  participants,
  currency,
  groupId,
  settlementMode,
  subgroups,
  subgroupSettlementPlan,
  individualSettlementPolicy,
  onSwitchToIndividual,
  groupBy,
  onGroupByChange,
}: {
  view: BalanceView
  settlementView: SettlementView
  balances: Balances
  suggestedSettlements: SuggestedSettlement[]
  participants: Participant[]
  currency: Currency | undefined
  groupId: string
  settlementMode: SettlementMode
  subgroups: SubgroupDefinition[]
  subgroupSettlementPlan?: SubgroupSettlementPlan
  individualSettlementPolicy?: IndividualSettlementPolicy
  onSwitchToIndividual?: () => void
  groupBy: SettlementDirection
  onGroupByChange: (value: SettlementDirection) => void
}) {
  if (!currency) return <SimpleEmptyState settlementView={settlementView} />

  if (
    settlementView !== 'direct' &&
    settlementMode === 'subgroups' &&
    subgroups.length > 0
  ) {
    return view === 'visual' ? (
      <VisualSubgroupSettlement
        groupId={groupId}
        currency={currency}
        participants={participants}
        settlementPlan={subgroupSettlementPlan}
        onSwitchToIndividual={onSwitchToIndividual}
      />
    ) : (
      <SubgroupSettlementCard
        groupId={groupId}
        currency={currency}
        participants={participants}
        settlementPlan={subgroupSettlementPlan}
        onSwitchToIndividual={onSwitchToIndividual}
        showBalances={false}
      />
    )
  }

  return view === 'visual' ? (
    <SettlementSection
      balances={balances}
      suggestedSettlements={suggestedSettlements}
      participants={participants}
      currency={currency}
      groupId={groupId}
      individualSettlementPolicy={individualSettlementPolicy}
      settlementView={settlementView}
    />
  ) : (
    <SimpleSuggestedPaymentsContent
      balances={balances}
      suggestedSettlements={suggestedSettlements}
      participants={participants}
      currency={currency}
      groupId={groupId}
      individualSettlementPolicy={individualSettlementPolicy}
      groupBy={groupBy}
      onGroupByChange={onGroupByChange}
      settlementView={settlementView}
    />
  )
}

function OriginalCurrencyPayments({
  view,
  settlementView,
  currencyBalances,
  participants,
  groupId,
  groupBy,
  onGroupByChange,
}: {
  view: BalanceView
  settlementView: SettlementView
  currencyBalances: CurrencyBalance[]
  participants: Participant[]
  groupId: string
  groupBy: SettlementDirection
  onGroupByChange: (value: SettlementDirection) => void
}) {
  const activeCurrencies = currencyBalances.filter(hasActivity)
  if (activeCurrencies.length === 0) {
    return <SimpleEmptyState settlementView={settlementView} />
  }

  return (
    <div className="divide-y-2 divide-border/80">
      {activeCurrencies.map((summary) => (
        <CurrencySection key={summary.currencyCode} currency={summary.currency}>
          {view === 'visual' ? (
            <SettlementSection
              balances={summary.balances}
              suggestedSettlements={summary.suggestedSettlements}
              participants={participants}
              currency={summary.currency}
              groupId={groupId}
              includeOriginalCurrency
              settlementView={settlementView}
            />
          ) : (
            <SimpleSuggestedPaymentsContent
              balances={summary.balances}
              suggestedSettlements={summary.suggestedSettlements}
              participants={participants}
              currency={summary.currency}
              currencyCode={summary.currencyCode}
              groupId={groupId}
              groupBy={groupBy}
              onGroupByChange={onGroupByChange}
              settlementView={settlementView}
            />
          )}
        </CurrencySection>
      ))}
    </div>
  )
}

function OriginalCurrencyOverview({
  settlementView,
  currencyBalances,
  participants,
}: {
  settlementView: SettlementView
  currencyBalances: CurrencyBalance[]
  participants: Participant[]
}) {
  const activeCurrencies = currencyBalances.filter((summary) =>
    hasOverviewContent(summary, participants),
  )
  if (activeCurrencies.length === 0) {
    return <SimpleEmptyState settlementView={settlementView} />
  }

  return (
    <div className="divide-y-2 divide-border/80">
      {activeCurrencies.map((summary) => (
        <CurrencySection key={summary.currencyCode} currency={summary.currency}>
          <SimpleBalanceOverviewContent
            balances={summary.balances}
            suggestedSettlements={summary.suggestedSettlements}
            participants={participants}
            currency={summary.currency}
          />
        </CurrencySection>
      ))}
    </div>
  )
}

function hasActivity(
  summary: Pick<CurrencyBalance, 'balances' | 'suggestedSettlements'>,
) {
  return (
    summary.suggestedSettlements.length > 0 ||
    Object.values(summary.balances).some((balance) => balance.total !== 0)
  )
}

function hasOverviewContent(
  summary: Pick<CurrencyBalance, 'balances' | 'suggestedSettlements'>,
  participants: Participant[],
): boolean {
  return (
    hasActivity(summary) &&
    overviewHasContent(
      summary.balances,
      summary.suggestedSettlements,
      participants,
    )
  )
}

/**
 * Whether the overview card has anything it can show: net balances or
 * settled-up chips. A zero-net participant who still appears on a settlement
 * leg (Direct cycles / legs on both sides) is not settled, but also has no net
 * balance, so an overview containing only such participants stays hidden.
 */
function overviewHasContent(
  balances: Balances,
  suggestedSettlements: SuggestedSettlement[],
  participants: Participant[],
): boolean {
  const legParticipantIds = new Set(
    suggestedSettlements.flatMap((leg) => [leg.from, leg.to]),
  )
  return participants.some((participant) => {
    const total = balances[participant.id]?.total ?? 0
    return total !== 0 || !legParticipantIds.has(participant.id)
  })
}

function SimpleBalanceOverviewContent({
  balances,
  suggestedSettlements,
  participants,
  currency,
}: {
  balances: Balances
  suggestedSettlements?: SuggestedSettlement[]
  participants: Participant[]
  currency: Currency
}) {
  const locale = useLocale()
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })
  const activeParticipants = participants.filter(
    (participant) => (balances[participant.id]?.total ?? 0) !== 0,
  )

  return (
    <div className="space-y-5">
      {activeParticipants.length > 0 && (
        <section aria-label={t('simple.netBalances')} className="space-y-3">
          <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {t('simple.netBalances')}
          </h3>
          <SettlementBalanceList
            identities={activeParticipants.map(
              (participant): SettlementIdentity => ({
                id: participant.id,
                name: participant.name,
                members: [participant],
                total: balances[participant.id]?.total ?? 0,
                removed: participant.removed,
              }),
            )}
            currency={currency}
            locale={locale}
            amountLabel={({ amount, isReceiving }) =>
              isReceiving
                ? t('simple.isOwed', { amount })
                : t('simple.owes', { amount })
            }
          />
        </section>
      )}
      <SettledParticipants
        participants={participants}
        balances={balances}
        suggestedSettlements={suggestedSettlements}
      />
    </div>
  )
}

function SimpleSuggestedPaymentsContent({
  balances,
  suggestedSettlements,
  participants,
  currency,
  currencyCode,
  groupId,
  individualSettlementPolicy,
  groupBy = 'pay',
  onGroupByChange,
  settlementView = 'simplified',
}: {
  balances: Balances
  suggestedSettlements: SuggestedSettlement[]
  participants: Participant[]
  currency: Currency
  currencyCode?: string
  groupId: string
  individualSettlementPolicy?: IndividualSettlementPolicy
  groupBy?: SettlementDirection
  onGroupByChange: (value: SettlementDirection) => void
  settlementView?: SettlementView
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })

  return (
    <div className="space-y-5">
      {settlementView !== 'direct' &&
      individualSettlementPolicy === 'all-individual' ? (
        <SettlementPolicyNote>
          {t('subgroups.individualAllHint')}
        </SettlementPolicyNote>
      ) : settlementView !== 'direct' &&
        individualSettlementPolicy === 'within-subgroups' ? (
        <SettlementPolicyNote>
          {t('subgroups.individualWithinHint')}
        </SettlementPolicyNote>
      ) : null}
      <SimpleSettlementDirections
        balances={balances}
        suggestedSettlements={suggestedSettlements}
        participants={participants}
        currency={currency}
        originalCurrencyCode={currencyCode}
        groupId={groupId}
        groupBy={groupBy}
        onGroupByChange={onGroupByChange}
        settlementView={settlementView}
      />
    </div>
  )
}

function SettledParticipants({
  participants,
  balances,
  suggestedSettlements = [],
}: {
  participants: Participant[]
  balances: Balances
  suggestedSettlements?: SuggestedSettlement[]
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })
  // A participant whose net is zero but who still appears on a settlement leg
  // (possible in Direct mode: cycles or legs on both sides) is not settled.
  const legParticipantIds = new Set(
    suggestedSettlements.flatMap((leg) => [leg.from, leg.to]),
  )
  const settled = participants.filter(
    (participant) =>
      (balances[participant.id]?.total ?? 0) === 0 &&
      !legParticipantIds.has(participant.id),
  )
  if (settled.length === 0) return null

  return (
    <section aria-label={t('direction.settledUp')} className="space-y-3">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {t('direction.settledUp')}
      </h3>
      <div className="flex flex-wrap gap-2">
        {settled.map((participant) => (
          <div
            key={participant.id}
            className="flex items-center gap-2 rounded-full border border-border/70 bg-muted/30 py-1 ps-1 pe-3 text-xs text-muted-foreground"
          >
            <SettlementAvatar
              members={[participant]}
              label={participant.name}
              size="xs"
            />
            <span className="max-w-32 truncate">{participant.name}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

function SettlementPolicyNote({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
      <Info
        className="mt-0.5 size-4 shrink-0 text-primary"
        aria-hidden="true"
      />
      <p>{children}</p>
    </div>
  )
}

function SimpleSettlementDirections({
  balances,
  suggestedSettlements,
  participants,
  currency,
  originalCurrencyCode,
  groupId,
  groupBy,
  onGroupByChange,
  settlementView = 'simplified',
}: {
  balances: Balances
  suggestedSettlements: SuggestedSettlement[]
  participants: Participant[]
  currency: Currency
  originalCurrencyCode?: string
  groupId: string
  groupBy: SettlementDirection
  onGroupByChange: (value: SettlementDirection) => void
  settlementView?: SettlementView
}) {
  const locale = useLocale()
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })
  const participantIdsWithBalance = (predicate: (total: number) => boolean) =>
    participants.reduce<string[]>((ids, participant) => {
      if (predicate(balances[participant.id]?.total ?? 0)) {
        ids.push(participant.id)
      }
      return ids
    }, [])
  const title =
    groupBy === 'pay' ? t('direction.toPay') : t('direction.toReceive')
  const participantIds =
    settlementView === 'direct'
      ? Array.from(
          new Set(
            suggestedSettlements.map((leg) =>
              groupBy === 'pay' ? leg.from : leg.to,
            ),
          ),
        )
      : participantIdsWithBalance(
          groupBy === 'pay' ? (total) => total < 0 : (total) => total > 0,
        )
  const groups = buildSettlementGroups(
    suggestedSettlements,
    participantIds,
    groupBy,
  )
  const findParticipant = (id: string): Participant | undefined =>
    participants.find((item) => item.id === id) ??
    (settlementView === 'direct'
      ? {
          id,
          name: t('subgroups.unknownParticipant'),
          removed: false,
        }
      : undefined)

  return (
    <section aria-label={title} className="space-y-3">
      <SettlementDirectionPicker
        value={groupBy}
        onChange={onGroupByChange}
        className="w-full sm:w-auto"
      />
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {settlementView === 'direct'
            ? t('settlementView.directEmpty')
            : t('Settlements.noSettlements')}
        </p>
      ) : (
        <div className="space-y-3">
          {groups.map((group) => {
            const participant = findParticipant(group.participantId)
            if (!participant) return null
            const total = sumSettlementLegs(group.legs)
            return (
              <SettlementGroupActions
                key={`${groupBy}-${group.participantId}`}
                group={group}
                currency={currency}
                originalCurrencyCode={originalCurrencyCode}
                groupId={groupId}
                participants={participants}
              >
                {(openFor) => (
                  <SettlementGroupCard
                    identity={{
                      id: participant.id,
                      name: participant.name,
                      members: [participant],
                      total,
                      removed: participant.removed,
                    }}
                    title={
                      <Trans
                        i18nKey={`Balances.direction.${groupBy === 'receive' ? 'participantReceives' : 'participantPays'}`}
                        components={{
                          strong: (
                            <strong className="font-semibold text-foreground" />
                          ),
                        }}
                        values={{ name: participant.name }}
                      />
                    }
                    amount={total}
                    currency={currency}
                    locale={locale}
                    action={
                      <SettlementGroupButton
                        group={group}
                        currency={currency}
                        participantName={participant.name}
                        onClick={() => openFor()}
                      />
                    }
                  >
                    {group.legs.map((leg) => {
                      const counterpartyId =
                        groupBy === 'pay' ? leg.to : leg.from
                      const counterparty = findParticipant(counterpartyId)
                      if (!counterparty) return null
                      const counterpartyName = counterparty.name
                      const legAmount = formatCurrency(
                        currency,
                        leg.amount,
                        locale,
                      )
                      const settleAriaLabel = t(
                        groupBy === 'pay'
                          ? 'direction.settlePaymentsBy'
                          : 'direction.settlePaymentsTo',
                        {
                          count: 1,
                          name: participant.name,
                          amount: legAmount,
                        },
                      )
                      return (
                        <SettlementLegRow
                          key={settlementLegKey(leg)}
                          counterparty={{
                            id: counterparty.id,
                            name: counterparty.name,
                            members: [counterparty],
                            total: 0,
                            removed: counterparty.removed,
                          }}
                          description={
                            <Trans
                              i18nKey={`Balances.direction.${groupBy === 'receive' ? 'fromParticipant' : 'toParticipant'}`}
                              components={{
                                strong: (
                                  <strong className="font-semibold text-foreground" />
                                ),
                              }}
                              values={{ name: counterpartyName }}
                            />
                          }
                          amount={leg.amount}
                          currency={currency}
                          locale={locale}
                          action={
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto shrink-0 p-0 text-xs"
                              onClick={() => openFor([settlementLegKey(leg)])}
                              aria-label={settleAriaLabel}
                              data-testid={`settlement-settle-${groupBy}-${leg.from}-${leg.to}`}
                            >
                              {t('direction.settle')}
                            </Button>
                          }
                        />
                      )
                    })}
                  </SettlementGroupCard>
                )}
              </SettlementGroupActions>
            )
          })}
        </div>
      )}
    </section>
  )
}

function SimpleEmptyState({
  settlementView = 'simplified',
}: {
  settlementView?: SettlementView
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })
  return (
    <p
      className="py-2 text-sm text-muted-foreground"
      data-testid="simple-empty-state"
    >
      {settlementView === 'direct'
        ? t('settlementView.directEmpty')
        : t('simple.empty')}
    </p>
  )
}
