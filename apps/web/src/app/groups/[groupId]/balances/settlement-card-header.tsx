import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

import {
  SettlementModePicker,
  type SettlementMode,
} from './settlement-controls'
import {
  SettlementViewSelector,
  type SettlementView,
} from './settlement-view-selector'

export function SettlementCardHeader({
  title,
  description,
  settlementMode,
  onSettlementModeChange,
  settlementView,
  onSettlementViewChange,
}: {
  title: ReactNode
  description: ReactNode
  settlementMode?: SettlementMode
  onSettlementModeChange?: (mode: SettlementMode) => void
  settlementView?: SettlementView
  onSettlementViewChange?: (view: SettlementView) => void
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Balances' })

  return (
    <CardHeader className="grid items-start gap-4 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-6 sm:py-6">
      <div className="min-w-0 sm:pt-0.5">
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
        {settlementView === 'direct' ? (
          <p
            className="mt-2 text-xs leading-snug text-muted-foreground"
            role="note"
          >
            {t('settlementView.directNote')}
          </p>
        ) : null}
      </div>
      {settlementView && onSettlementViewChange ? (
        <div className="flex w-full min-w-0 flex-col gap-3 sm:justify-self-end lg:flex-row lg:items-start">
          <div className="w-full min-w-0 space-y-1 lg:w-auto">
            <span className="block text-[11px] font-medium tracking-wide text-muted-foreground uppercase sm:text-end">
              {t('settlementView.label')}
            </span>
            <SettlementViewSelector
              value={settlementView}
              onChange={onSettlementViewChange}
            />
          </div>
          {settlementMode && onSettlementModeChange ? (
            <div className="w-full min-w-0 space-y-1 lg:w-auto">
              <span className="block text-[11px] font-medium tracking-wide text-muted-foreground uppercase sm:text-end">
                {t('settlementMode.label')}
              </span>
              <SettlementModePicker
                value={settlementMode}
                onChange={onSettlementModeChange}
              />
            </div>
          ) : null}
        </div>
      ) : settlementMode && onSettlementModeChange ? (
        <div className="w-full min-w-0 space-y-1 sm:w-auto sm:min-w-52 sm:justify-self-end">
          <span className="block text-[11px] font-medium tracking-wide text-muted-foreground uppercase sm:text-end">
            {t('settlementMode.label')}
          </span>
          <SettlementModePicker
            value={settlementMode}
            onChange={onSettlementModeChange}
          />
        </div>
      ) : null}
    </CardHeader>
  )
}
