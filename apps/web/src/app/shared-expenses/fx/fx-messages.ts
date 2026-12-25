import { useTranslation } from 'react-i18next'

export function useSharedExpenseFxMessages() {
  return useTranslation(undefined, { keyPrefix: 'SharedExpenses' }).t
}
