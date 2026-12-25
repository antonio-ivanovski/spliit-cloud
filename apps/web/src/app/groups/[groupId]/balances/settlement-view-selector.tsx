import { ArrowLeftRight, Combine } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'

export type SettlementView = 'simplified' | 'direct'

export function SettlementViewSelector({
  value,
  onChange,
  className,
}: {
  value: SettlementView
  onChange: (value: SettlementView) => void
  className?: string
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })

  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => {
        if (next === 'simplified' || next === 'direct') onChange(next)
      }}
      aria-label={t('settlementView.title')}
      className={cn(
        'inline-flex w-full min-w-0 gap-0.5 rounded-lg border border-border bg-muted/40 p-0.5 sm:w-auto sm:shrink-0',
        className,
      )}
    >
      <SettlementViewOption
        value="simplified"
        selected={value === 'simplified'}
        icon={Combine}
        title={t('settlementView.simplified')}
      />
      <SettlementViewOption
        value="direct"
        selected={value === 'direct'}
        icon={ArrowLeftRight}
        title={t('settlementView.direct')}
      />
    </RadioGroup>
  )
}

function SettlementViewOption({
  value,
  selected,
  icon: Icon,
  title,
}: {
  value: SettlementView
  selected: boolean
  icon: typeof Combine
  title: string
}) {
  return (
    <label
      className={cn(
        'group flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors sm:flex-none',
        selected
          ? 'bg-card text-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground',
      )}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate font-medium">{title}</span>
      <RadioGroupItem value={value} className="sr-only" />
    </label>
  )
}
